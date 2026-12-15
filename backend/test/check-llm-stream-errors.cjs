#!/usr/bin/env node
/*
 * Errors inside an LLM stream (T-562).
 *
 * A provider can answer HTTP 200 and report the failure inside the SSE stream:
 * Anthropic `event: error` (`overloaded_error` …), OpenAI-compatible servers a
 * chunk `{"error": {...}}` or `{"error": "..."}`. Such a turn must fail with the
 * provider's message instead of ending as an empty answer:
 *
 * 1. Classification without HTTP status, by type/code (unknown → transient).
 * 2. All four streaming parsers of LlmClient (Anthropic / OpenAI-compatible,
 *    with and without tools) throw it — before and after the first token; the
 *    tokens before the error are still yielded.
 * 3. End to end through ChatRunner + GatewayProcessor + BalancerGateway:
 *    before the first token a transient error is retried (T-559), a
 *    deterministic one is not; after the first token there is no retry, the
 *    client gets the partial text and then the error.
 * 4. A genuinely empty stream without an error event stays a normal turn.
 *
 * Real LlmClient / ChatRunner / StreamRelay / GatewayProcessor / BalancerGateway;
 * `fetch` is a scripted fake. Loads from dist/ (run `npm run build`).
 */
const path = require('node:path');
const assert = require('node:assert/strict');
const { ReadableStream } = require('node:stream/web');
const { Response } = globalThis;

function loadCompiled(rel) {
  const abs = path.resolve(__dirname, '..', 'dist', rel);
  try { return require(abs); } catch (err) {
    console.error(`Failed to load ${abs}. Run \`npm run build\` first.`);
    console.error(err.message);
    process.exit(2);
  }
}
require(path.resolve(__dirname, '..', 'node_modules', 'reflect-metadata'));

process.env.LLM_CHAT_RETRY_DELAY_MS = '10';
process.env.LLM_PROGRESS_INTERVAL_MS = '50';

const { LlmClient } = loadCompiled('balancer/llm-client.service.js');
const { ChatRunner } = loadCompiled('balancer/chat-runner.service.js');
const { StreamRelay } = loadCompiled('balancer/stream-relay.service.js');
const { BalancerGateway } = loadCompiled('balancer/balancer-gateway.service.js');
const { GatewayProcessor } = loadCompiled('balancer/gateway.processor.js');
const { EndpointAllocator } = loadCompiled('balancer/endpoint-allocator.service.js');
const { LlmHealthService } = loadCompiled('balancer/llm-health.service.js');
const { LlmStreamError, readStreamError, isTransientLlmError } = loadCompiled('balancer/llm-errors.js');

const enc = new TextEncoder();

function sse(lines) {
  let i = 0;
  const body = new ReadableStream({
    pull(controller) {
      if (i >= lines.length) { controller.close(); return; }
      controller.enqueue(enc.encode(lines[i++]));
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

// ---- stream fixtures ---------------------------------------------------------

const aEv = (o) => `event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`;
const oData = (o) => `data: ${typeof o === 'string' ? o : JSON.stringify(o)}\n\n`;

const ANTHROPIC_OVERLOADED = { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } };
const ANTHROPIC_INVALID = { type: 'error', error: { type: 'invalid_request_error', message: 'prompt is too long' } };
const OPENAI_SERVER = { error: { message: 'The server had an error while processing your request', type: 'server_error', code: null } };
const OPENAI_CONTEXT = { error: { message: 'maximum context length is 4096 tokens', type: 'invalid_request_error', code: 'context_length_exceeded' } };
const OPENAI_STRING = { error: 'Model unloaded' };

function anthropicStream(errorEvent, textBefore) {
  const out = [aEv({ type: 'message_start', message: {} })];
  if (textBefore) {
    out.push(aEv({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }));
    out.push(aEv({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: textBefore } }));
  }
  if (errorEvent) out.push(aEv(errorEvent));
  else out.push(aEv({ type: 'message_delta', delta: { stop_reason: 'end_turn' } }), aEv({ type: 'message_stop' }));
  return out;
}

function openAiStream(errorChunk, textBefore) {
  const out = [];
  if (textBefore) out.push(oData({ choices: [{ delta: { content: textBefore } }] }));
  if (errorChunk) out.push(oData(errorChunk));
  else out.push(oData({ choices: [{ delta: {}, finish_reason: 'stop' }] }), oData('[DONE]'));
  return out;
}

const streamFor = (provider, errorEvent, textBefore) =>
  provider === 'anthropic' ? anthropicStream(errorEvent, textBefore) : openAiStream(errorEvent, textBefore);

async function withFetch(makeLines, fn) {
  const realFetch = global.fetch;
  let calls = 0;
  global.fetch = async () => { calls += 1; return sse(makeLines(calls)); };
  try { return await fn(() => calls); } finally { global.fetch = realFetch; }
}

const BASE = { baseUrl: 'http://fake', model: 'm', apiKey: 'k', temperature: 0, maxTokens: 50 };
const MESSAGES = [{ role: 'user', content: 'hi' }];
const TOOLS = [{ type: 'function', function: { name: 't', description: 'd', parameters: { type: 'object', properties: {} } } }];

/** Runs one parser; returns the yielded content and the thrown error (or null). */
async function drive(provider, withTools) {
  const client = new LlmClient();
  const opts = { ...BASE, provider, messages: MESSAGES };
  const iter = !withTools
    ? client.chatStream(opts)
    : provider === 'anthropic'
      ? client.chatStreamAnthropicTools({ ...opts, tools: TOOLS })
      : client.chatStreamOpenAiTools({ ...opts, tools: TOOLS });
  const content = [];
  const events = [];
  try {
    for await (const ev of iter) {
      if (typeof ev === 'string') content.push(ev);
      else { events.push(ev); if (ev.type === 'content') content.push(ev.delta); }
    }
  } catch (err) {
    return { content: content.join(''), events, error: err };
  }
  return { content: content.join(''), events, error: null };
}

// ---- 1. classification -------------------------------------------------------

function classifiesStreamErrors() {
  const cases = [
    [ANTHROPIC_OVERLOADED, true, /Overloaded/],
    [{ type: 'error', error: { type: 'api_error', message: 'Internal' } }, true, /Internal/],
    [{ type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } }, true, /slow down/],
    [ANTHROPIC_INVALID, false, /prompt is too long/],
    [{ type: 'error', error: { type: 'authentication_error', message: 'bad key' } }, false, /bad key/],
    [{ type: 'error', error: { type: 'permission_error', message: 'no' } }, false, /no/],
    [{ type: 'error', error: { type: 'not_found_error', message: 'model?' } }, false, /model\?/],
    [OPENAI_SERVER, true, /server had an error/],
    [{ error: { message: 'Rate limit reached', type: 'requests', code: 'rate_limit_exceeded' } }, true, /Rate limit/],
    [OPENAI_CONTEXT, false, /maximum context length/],
    [{ error: { message: 'bad', type: 'invalid_request_error', code: null } }, false, /bad/],
    // vLLM: exception name as type, HTTP status as numeric code.
    [{ error: { object: 'error', message: 'too long', type: 'BadRequestError', code: 400 } }, false, /too long/],
    [{ error: { message: 'busy', type: 'weird', code: 503 } }, true, /busy/],
    [{ error: { message: 'nope', code: 422 } }, false, /nope/],
    [{ error: { message: 'slow', status: 429 } }, true, /slow/],
    // Unknown → transient, like isTransientLlmError for unknown errors.
    [OPENAI_STRING, true, /Model unloaded/],
    [{ error: { message: 'something odd' } }, true, /something odd/],
    [{ error: {} }, true, /unknown error/],
    // Legacy vLLM: the frame itself is the error.
    [{ object: 'error', message: 'too long', type: 'BadRequestError', code: 400 }, false, /\(BadRequestError\): too long/],
    [{ object: 'error', message: 'engine dead', type: 'InternalServerError', code: 500 }, true, /engine dead/],
  ];
  for (const [chunk, transient, re] of cases) {
    const err = readStreamError(chunk, 'X');
    assert.ok(err instanceof LlmStreamError, `recognised: ${JSON.stringify(chunk)}`);
    assert.equal(isTransientLlmError(err), transient, `transient? ${JSON.stringify(chunk)}`);
    assert.match(err.message, re);
    assert.match(err.message, /^X stream error/);
  }
  assert.match(readStreamError(ANTHROPIC_OVERLOADED, 'Anthropic').message, /^Anthropic stream error \(overloaded_error\): Overloaded$/);
  // Regular chunks are no errors.
  for (const chunk of [
    undefined, {}, { choices: [{ delta: { content: 'x' } }] }, { error: null }, { error: '' },
    { type: 'content_block_delta', delta: { type: 'text_delta', text: 'error' } }, { type: 'ping' },
    { error: 0 }, { error: false }, { object: 'chat.completion.chunk', choices: [] },
  ]) {
    assert.equal(readStreamError(chunk, 'X'), undefined, `no error: ${JSON.stringify(chunk)}`);
  }
}

// ---- 2. parsers ----------------------------------------------------------------

async function parsersThrowBeforeAndAfterFirstToken() {
  const matrix = [
    ['anthropic', ANTHROPIC_OVERLOADED, /Overloaded/],
    ['openai-compatible', OPENAI_SERVER, /server had an error/],
    ['openai-compatible', OPENAI_STRING, /Model unloaded/],
  ];
  for (const [provider, errorEvent, re] of matrix) {
    for (const withTools of [false, true]) {
      for (const textBefore of ['', 'Teil']) {
        const label = `${provider} tools=${withTools} before=${JSON.stringify(textBefore)} ${JSON.stringify(errorEvent)}`;
        const r = await withFetch(() => streamFor(provider, errorEvent, textBefore), () => drive(provider, withTools));
        assert.ok(r.error instanceof LlmStreamError, `${label}: throws LlmStreamError, got ${r.error}`);
        assert.match(r.error.message, re, label);
        assert.equal(r.content, textBefore, `${label}: text before the error is yielded`);
        assert.ok(!r.events.some((e) => e.type === 'finish'), `${label}: no finish after an error`);
      }
    }
  }
}

async function emptyStreamIsNoError() {
  for (const provider of ['anthropic', 'openai-compatible']) {
    for (const withTools of [false, true]) {
      const r = await withFetch(() => streamFor(provider, null, ''), () => drive(provider, withTools));
      assert.equal(r.error, null, `${provider} tools=${withTools}: empty answer is not an error`);
      assert.equal(r.content, '');
      if (withTools) assert.ok(r.events.some((e) => e.type === 'finish' && e.reason === 'stop'), JSON.stringify(r.events));
    }
  }
}

// ---- 3. end to end -------------------------------------------------------------

function harness(provider, ids = ['a']) {
  const relay = new StreamRelay();
  const health = new LlmHealthService();
  const endpoints = {
    listForPool: async () => ids.map((id) => ({ id, provider, baseUrl: `http://${id}`, model: 'm', concurrency: 1, timeoutMs: 1, visionCapable: false })),
    getDecryptedApiKey: async () => 'k',
  };
  const allocator = new EndpointAllocator(endpoints, health);
  const runner = new ChatRunner(new LlmClient(), relay);
  const proc = new GatewayProcessor(allocator, endpoints, {}, health, { record: async () => {} }, relay, runner);
  let n = 0;
  const queue = {
    enqueue: async (job) => {
      const jobId = `job-${++n}`;
      setImmediate(() => { void proc.process({ id: jobId, token: 't', timestamp: Date.now(), data: { purpose: 'chat', payload: job.payload } }); });
      return jobId;
    },
  };
  const gateway = new BalancerGateway(queue, relay, {}, {}, {});
  return { gateway, allocator };
}

async function runTurn(provider, withTools, makeLines) {
  return withFetch(makeLines, async (calls) => {
    const { gateway, allocator } = harness(provider);
    const events = [];
    const retries = [];
    let error = null;
    try {
      for await (const ev of gateway.runChat({
        withTools, messages: MESSAGES, tools: withTools ? TOOLS : undefined, temperature: 0, maxTokens: 50,
        onRetry: (i) => retries.push(i),
      })) events.push(ev);
    } catch (err) {
      error = err;
    }
    const content = events.filter((e) => e.type === 'content').map((e) => e.delta).join('');
    return { events, retries, error, content, calls: calls(), inFlight: allocator.inFlight('a') };
  });
}

async function transientBeforeFirstTokenIsRetried() {
  for (const [provider, errorEvent] of [['anthropic', ANTHROPIC_OVERLOADED], ['openai-compatible', OPENAI_SERVER], ['openai-compatible', OPENAI_STRING]]) {
    for (const withTools of [false, true]) {
      const label = `${provider} tools=${withTools}`;
      // Fails twice, then answers.
      const ok = await runTurn(provider, withTools, (n) => (n < 3 ? streamFor(provider, errorEvent, '') : streamFor(provider, null, 'Hallo')));
      assert.equal(ok.error, null, `${label}: third attempt succeeds, got ${ok.error}`);
      assert.equal(ok.calls, 3, label);
      assert.equal(ok.retries.length, 2, label);
      assert.match(ok.retries[0].reason, /stream error/, label);
      assert.equal(ok.content, 'Hallo', label);
      // Fails every time: three attempts, then the provider's message.
      const bad = await runTurn(provider, withTools, () => streamFor(provider, errorEvent, ''));
      assert.equal(bad.calls, 3, `${label}: three attempts`);
      assert.ok(bad.error, `${label}: ends with an error`);
      assert.match(bad.error.message, /stream error/, label);
      assert.equal(bad.content, '', label);
      assert.equal(bad.inFlight, 0, `${label}: slot released`);
    }
  }
}

async function deterministicBeforeFirstTokenIsNotRetried() {
  for (const [provider, errorEvent, re] of [['anthropic', ANTHROPIC_INVALID, /prompt is too long/], ['openai-compatible', OPENAI_CONTEXT, /maximum context length/]]) {
    for (const withTools of [false, true]) {
      const r = await runTurn(provider, withTools, () => streamFor(provider, errorEvent, ''));
      assert.equal(r.calls, 1, `${provider} tools=${withTools}: one attempt`);
      assert.equal(r.retries.length, 0);
      assert.ok(r.error);
      assert.match(r.error.message, re);
    }
  }
}

async function errorAfterFirstTokenKeepsTextAndIsNotRetried() {
  for (const [provider, errorEvent, re] of [['anthropic', ANTHROPIC_OVERLOADED, /Overloaded/], ['openai-compatible', OPENAI_SERVER, /server had an error/]]) {
    for (const withTools of [false, true]) {
      const label = `${provider} tools=${withTools}`;
      const r = await runTurn(provider, withTools, () => streamFor(provider, errorEvent, 'Die halbe'));
      assert.equal(r.calls, 1, `${label}: committed output is not retried`);
      assert.equal(r.retries.length, 0, label);
      assert.equal(r.content, 'Die halbe', `${label}: the partial text reached the client`);
      assert.ok(r.error, `${label}: then the error`);
      assert.match(r.error.message, re, label);
    }
  }
}

async function emptyTurnEndsNormally() {
  for (const provider of ['anthropic', 'openai-compatible']) {
    for (const withTools of [false, true]) {
      const r = await runTurn(provider, withTools, () => streamFor(provider, null, ''));
      assert.equal(r.error, null, `${provider} tools=${withTools}: empty answer, no error`);
      assert.equal(r.calls, 1);
      assert.equal(r.content, '');
    }
  }
}

async function whitespaceBeforeErrorIsNotCommitted() {
  for (const [provider, errorEvent] of [['anthropic', ANTHROPIC_OVERLOADED], ['openai-compatible', OPENAI_SERVER]]) {
    for (const withTools of [false, true]) {
      const label = `${provider} tools=${withTools}`;
      // "\n" first (some chat templates), then the error; the retry answers.
      const ok = await runTurn(provider, withTools, (n) => streamFor(provider, n === 1 ? errorEvent : null, n === 1 ? '\n' : '\nHallo'));
      assert.equal(ok.calls, 2, `${label}: whitespace does not commit, the turn is retried`);
      assert.equal(ok.error, null, label);
      assert.equal(ok.content, '\nHallo', `${label}: held whitespace is delivered once, with the text`);
      // A whitespace-only answer is still delivered.
      const ws = await runTurn(provider, withTools, () => streamFor(provider, null, '\n'));
      assert.equal(ws.error, null, label);
      assert.equal(ws.content, '\n', label);
    }
  }
}

(async () => {
  const cases = [
    ['whitespace before an in-stream error does not commit the turn', whitespaceBeforeErrorIsNotCommitted],
    ['classification by type/code/status, unknown → transient', classifiesStreamErrors],
    ['all four parsers throw the provider error, before and after the first token', parsersThrowBeforeAndAfterFirstToken],
    ['an empty stream without error event is no error (parsers)', emptyStreamIsNoError],
    ['transient in-stream error before the first token is retried (T-559)', transientBeforeFirstTokenIsRetried],
    ['deterministic in-stream error before the first token is not retried', deterministicBeforeFirstTokenIsNotRetried],
    ['in-stream error after the first token: partial text, then error, no retry', errorAfterFirstTokenKeepsTextAndIsNotRetried],
    ['an empty turn without error event ends normally (end to end)', emptyTurnEndsNormally],
  ];
  let failed = 0;
  for (const [name, fn] of cases) {
    try { await fn(); console.log(`ok   ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}\n     ${e && e.message}`); }
  }
  if (failed) { console.error(`${failed} failing`); process.exit(1); }
  console.log('all llm stream error checks passed');
  process.exit(0);
})();
