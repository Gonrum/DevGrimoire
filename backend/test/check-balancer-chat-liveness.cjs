#!/usr/bin/env node
/*
 * Balancer chat turn liveness (IDE agent stall, 2026-11-24).
 *
 * 1. A tool call that streams for longer than the gateway idle window must not
 *    time out: `chatStreamOpenAiTools` buffers tool-call deltas until the end of
 *    the stream, so the worker has to report upstream activity on its own.
 * 2. Same for the Anthropic tool stream (input_json_delta is buffered too).
 * 3. A cancelled job (client abort / gateway idle timeout) must abort the
 *    upstream request instead of holding the pool slot until the provider
 *    finishes on its own — also when the cancel is seen between two content
 *    events — and must not fail over to another endpoint.
 * 5. First byte (model load / prefill, 2026-11-25): before the first data line
 *    the worker heartbeats for up to LLM_FIRST_TOKEN_TIMEOUT_MS, so a silent
 *    upstream outlives the idle window; after it the idle window applies again.
 * 4. SSE keep-alive comments (`: ping`) are not activity: a stream that only
 *    sends those still times out. The progress interval is clamped below the
 *    idle window.
 * 6. Chat retries (T-559): a turn failing before any output gets up to
 *    CHAT_ATTEMPTS_PER_ENDPOINT attempts per endpoint, then fails over; no
 *    retry after a cancel or committed output; the health circuit cannot cut
 *    the sequence short; a busy endpoint is waited for, not counted; the
 *    client learns about each retry and the pause keeps the turn alive.
 *    Deterministic failures (4xx except 408/429, configuration) are not
 *    retried; a registry error while waiting does not restart the job.
 *
 * Real LlmClient + ChatRunner + StreamRelay + BalancerGateway; `fetch` is a
 * scripted fake. No network, no Redis. Loads from dist/ (run `npm run build`).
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

// Gateway idle window for this check (read at call time by runChat).
const IDLE_MS = 400;
process.env.POOL_WAIT_TIMEOUT_MS = String(IDLE_MS);
process.env.LLM_PROGRESS_INTERVAL_MS = '50';
// Pre-first-byte limit for this check (read at call time by ChatRunner.run).
const FIRST_TOKEN_MS = 1500;
process.env.LLM_FIRST_TOKEN_TIMEOUT_MS = String(FIRST_TOKEN_MS);
// Pause between chat retries (read at call time by the processor).
process.env.LLM_CHAT_RETRY_DELAY_MS = '20';

const { LlmClient } = loadCompiled('balancer/llm-client.service.js');
const { ChatRunner } = loadCompiled('balancer/chat-runner.service.js');
const { StreamRelay } = loadCompiled('balancer/stream-relay.service.js');
const { BalancerGateway } = loadCompiled('balancer/balancer-gateway.service.js');
const { GatewayProcessor, CHAT_ATTEMPTS_PER_ENDPOINT } = loadCompiled('balancer/gateway.processor.js');
const { EndpointAllocator } = loadCompiled('balancer/endpoint-allocator.service.js');
const { LlmHealthService } = loadCompiled('balancer/llm-health.service.js');
const { LlmHttpError, LlmConfigError, isTransientLlmError } = loadCompiled('balancer/llm-errors.js');
const { progressIntervalMs } = loadCompiled('balancer/chat-runner.service.js');

const enc = new TextEncoder();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** SSE response whose chunks arrive `gapMs` apart; honours the request signal. */
function sseResponse(chunks, gapMs, signal, state) {
  const body = new ReadableStream({
    async pull(controller) {
      if (state.i >= chunks.length) { controller.close(); return; }
      await new Promise((resolve, reject) => {
        const t = setTimeout(resolve, gapMs);
        if (signal) {
          if (signal.aborted) { clearTimeout(t); reject(signal.reason ?? new Error('aborted')); return; }
          signal.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason ?? new Error('aborted')); }, { once: true });
        }
      });
      controller.enqueue(enc.encode(chunks[state.i++]));
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function openAiToolChunks(n) {
  const out = [];
  out.push(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'ws_edit', arguments: '{' } }] } }] })}\n\n`);
  for (let i = 0; i < n; i++) {
    out.push(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: i === 0 ? '"path":"greet.js"' : ' ' } }] } }] })}\n\n`);
  }
  out.push(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '}' } }] }, finish_reason: 'tool_calls' }] })}\n\n`);
  out.push('data: [DONE]\n\n');
  return out;
}

function anthropicToolChunks(n) {
  const ev = (o) => `event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`;
  const out = [ev({ type: 'message_start', message: {} })];
  out.push(ev({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu1', name: 'ws_edit', input: {} } }));
  out.push(ev({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"path":"greet.js"' } }));
  for (let i = 0; i < n; i++) out.push(ev({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: ' ' } }));
  out.push(ev({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '}' } }));
  out.push(ev({ type: 'message_delta', delta: { stop_reason: 'tool_use' } }));
  out.push(ev({ type: 'message_stop' }));
  return out;
}

/** Minimal queue stand-in: enqueue runs the ChatRunner like the processor would. */
function wire(slot, onRunSettled) {
  const relay = new StreamRelay();
  const runner = new ChatRunner(new LlmClient(), relay);
  let n = 0;
  const queue = {
    enqueue: async (job) => {
      const jobId = `job-${++n}`;
      setImmediate(() => {
        runner.run(jobId, slot, 'k', { withTools: true, messages: job.payload.messages, tools: job.payload.tools })
          .then(() => onRunSettled?.(null), (e) => { onRunSettled?.(e); relay.publish(jobId, { type: 'error', status: 502, message: String(e && e.message) }); });
      });
      return jobId;
    },
  };
  const gateway = new BalancerGateway(queue, relay, {}, {}, {});
  return { gateway, relay, runner };
}

const TOOLS = [{ type: 'function', function: { name: 'ws_edit', description: 'edit', parameters: { type: 'object', properties: {} } } }];
const MESSAGES = [{ role: 'user', content: 'Ändere greet.js' }];

async function collect(gateway) {
  const events = [];
  for await (const ev of gateway.runChat({ withTools: true, messages: MESSAGES, tools: TOOLS, temperature: 0, maxTokens: 100 })) events.push(ev);
  return events;
}

async function slowToolCallDoesNotIdleOut(provider, chunks) {
  const realFetch = global.fetch;
  global.fetch = async (_url, init) => sseResponse(chunks, 40, init && init.signal, { i: 0 });
  try {
    const { gateway } = wire({ id: 'ep', provider, baseUrl: 'http://fake', model: 'm', timeoutMs: 30000 });
    const t0 = Date.now();
    const events = await collect(gateway);
    const took = Date.now() - t0;
    assert.ok(took > IDLE_MS * 1.5, `stream must outlast the idle window to be a meaningful check (took ${took} ms)`);
    const call = events.find((e) => e.type === 'tool_call');
    assert.ok(call, `${provider}: tool_call must arrive, got ${JSON.stringify(events)}`);
    assert.equal(call.name, 'ws_edit');
    assert.deepEqual(JSON.parse(call.arguments), { path: 'greet.js' });
    assert.ok(events.some((e) => e.type === 'finish' && e.reason === 'tool_calls'), `${provider}: finish tool_calls expected`);
    assert.ok(!events.some((e) => e.type === 'progress'), 'progress is a relay-internal signal and must not reach the chat loop');
  } finally {
    global.fetch = realFetch;
  }
}

async function cancelAbortsUpstream() {
  const realFetch = global.fetch;
  let upstreamSignal = null;
  // Never finishes on its own: one keep-alive comment per 50 ms, forever.
  global.fetch = async (_url, init) => {
    upstreamSignal = init && init.signal;
    const forever = new Proxy([], { get: (t, k) => (k === 'length' ? Infinity : typeof k === 'string' && /^\d+$/.test(k) ? ': ping\n\n' : t[k]) });
    return sseResponse(forever, 50, upstreamSignal, { i: 0 });
  };
  try {
    const relay = new StreamRelay();
    const runner = new ChatRunner(new LlmClient(), relay);
    const events = [];
    const sub = relay.subscribe('job-x').subscribe({ next: (e) => events.push(e) });
    const slot = { id: 'ep', provider: 'openai-compatible', baseUrl: 'http://fake', model: 'm', timeoutMs: 30000 };
    const run = runner.run('job-x', slot, null, { withTools: true, messages: MESSAGES, tools: TOOLS });
    await sleep(200);
    relay.cancel('job-x');
    const outcome = await Promise.race([
      run.then(() => 'resolved', (e) => `rejected: ${e && e.message}`),
      sleep(3000).then(() => 'still running'),
    ]);
    assert.equal(outcome, 'resolved', 'cancelled job must end promptly and without an error (no failover, no health penalty)');
    assert.ok(upstreamSignal, 'the upstream request must carry an abort signal');
    assert.equal(upstreamSignal.aborted, true, 'cancel must abort the upstream request');
    assert.ok(events.some((e) => e.type === 'done'), 'cancelled job still ends its relay stream');
    sub.unsubscribe();
  } finally {
    global.fetch = realFetch;
  }
}

/** Endless SSE stream: `line` every 40 ms until the request is aborted. */
function endless(line) {
  return new Proxy([], { get: (t, k) => (k === 'length' ? Infinity : typeof k === 'string' && /^\d+$/.test(k) ? line : t[k]) });
}

async function cancelMidStreamAbortsUpstream() {
  const realFetch = global.fetch;
  const realSetInterval = global.setInterval;
  let upstreamSignal = null;
  const contentLine = `data: ${JSON.stringify({ choices: [{ delta: { content: 'x' } }] })}\n\n`;
  global.fetch = async (_url, init) => {
    upstreamSignal = init && init.signal;
    return sseResponse(endless(contentLine), 40, upstreamSignal, { i: 0 });
  };
  // Disable the cancel poll so only the loop's own `break` path is exercised:
  // that path must end the upstream request by itself.
  global.setInterval = () => ({ unref() {}, ref() {} });
  try {
    const relay = new StreamRelay();
    const runner = new ChatRunner(new LlmClient(), relay);
    const slot = { id: 'ep', provider: 'openai-compatible', baseUrl: 'http://fake', model: 'm', timeoutMs: 30000 };
    const run = runner.run('job-m', slot, null, { withTools: true, messages: MESSAGES, tools: TOOLS });
    await sleep(200);
    relay.cancel('job-m');
    const outcome = await Promise.race([
      run.then(() => 'resolved', (e) => `rejected: ${e && e.message}`),
      sleep(2000).then(() => 'still running'),
    ]);
    assert.equal(outcome, 'resolved');
    assert.ok(upstreamSignal, 'the upstream request must carry an abort signal');
    assert.equal(upstreamSignal.aborted, true, 'breaking out of a cancelled content stream must abort the upstream request');
  } finally {
    global.fetch = realFetch;
    global.setInterval = realSetInterval;
  }
}

async function keepAliveOnlyStreamStillTimesOut() {
  const realFetch = global.fetch;
  let upstreamSignal = null;
  global.fetch = async (_url, init) => {
    upstreamSignal = init && init.signal;
    return sseResponse(endless(': ping\n\n'), 40, upstreamSignal, { i: 0 });
  };
  try {
    const { gateway } = wire({ id: 'ep', provider: 'openai-compatible', baseUrl: 'http://fake', model: 'm', timeoutMs: 30000 });
    const t0 = Date.now();
    const outcome = await Promise.race([
      collect(gateway).then(() => 'completed', (e) => `rejected: ${e && e.message}`),
      sleep(FIRST_TOKEN_MS * 3).then(() => 'still running'),
    ]);
    // Pings are not data lines, so the turn never leaves the pre-first-byte
    // phase: the heartbeat carries it, bounded by the first-token limit.
    assert.match(outcome, /no response from model within/, `keep-alive comments must not count as activity (got ${outcome})`);
    assert.ok(Date.now() - t0 >= FIRST_TOKEN_MS * 0.9, 'bounded by the first-token limit, not the idle window');
    await sleep(800); // cancel poll interval
    assert.equal(upstreamSignal && upstreamSignal.aborted, true, 'the timed-out turn must abort its upstream request');
  } finally {
    global.fetch = realFetch;
  }
}

function progressIntervalIsClamped() {
  const saved = process.env.LLM_PROGRESS_INTERVAL_MS;
  try {
    process.env.LLM_PROGRESS_INTERVAL_MS = String(IDLE_MS * 10);
    assert.ok(progressIntervalMs() <= IDLE_MS / 4, `interval ${progressIntervalMs()} must stay below a quarter of the idle window ${IDLE_MS}`);
    process.env.LLM_PROGRESS_INTERVAL_MS = '50';
    assert.equal(progressIntervalMs(), 50);
  } finally {
    process.env.LLM_PROGRESS_INTERVAL_MS = saved;
  }
}

/** SSE response with an explicit delay before each chunk; honours the request signal. */
function delayedSse(chunks, delays, signal) {
  let i = 0;
  const body = new ReadableStream({
    async pull(controller) {
      if (i >= chunks.length) { controller.close(); return; }
      const d = delays[i] ?? 0;
      await new Promise((resolve, reject) => {
        const t = setTimeout(resolve, d);
        if (signal) {
          if (signal.aborted) { clearTimeout(t); reject(signal.reason ?? new Error('aborted')); return; }
          signal.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason ?? new Error('aborted')); }, { once: true });
        }
      });
      controller.enqueue(enc.encode(chunks[i++]));
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

const CONTENT_LINE = `data: ${JSON.stringify({ choices: [{ delta: { content: 'hi' } }] })}\n\n`;
const FINISH_LINE = `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`;
const OA_SLOT = { id: 'ep', provider: 'openai-compatible', baseUrl: 'http://fake', model: 'm', timeoutMs: 30000 };

async function silentBeforeFirstByteSurvivesIdleWindow() {
  const realFetch = global.fetch;
  global.fetch = async (_url, init) => delayedSse([CONTENT_LINE, FINISH_LINE, 'data: [DONE]\n\n'], [IDLE_MS * 2.5, 10, 10], init && init.signal);
  try {
    const { gateway } = wire(OA_SLOT);
    const t0 = Date.now();
    const events = await collect(gateway);
    const took = Date.now() - t0;
    assert.ok(took > IDLE_MS * 2 && took < FIRST_TOKEN_MS, `silence must exceed the idle window but not the first-token limit (took ${took} ms)`);
    assert.ok(events.some((e) => e.type === 'content' && e.delta === 'hi'), `content expected, got ${JSON.stringify(events)}`);
  } finally {
    global.fetch = realFetch;
  }
}

async function silentBeyondFirstTokenLimitFails() {
  const realSetInterval = global.setInterval, realClearInterval = global.clearInterval;
  const realSetTimeout = global.setTimeout, realClearTimeout = global.clearTimeout;
  const liveIntervals = new Set(), liveTimeouts = new Set(), ftHandles = new Set();
  global.setInterval = (fn, ms, ...a) => { const h = realSetInterval(fn, ms, ...a); liveIntervals.add(h); return h; };
  global.clearInterval = (h) => { liveIntervals.delete(h); return realClearInterval(h); };
  global.setTimeout = (fn, ms, ...a) => { const h = realSetTimeout(fn, ms, ...a); liveTimeouts.add(h); if (ms === FIRST_TOKEN_MS) ftHandles.add(h); return h; };
  global.clearTimeout = (h) => { liveTimeouts.delete(h); return realClearTimeout(h); };
  const realFetch = global.fetch;
  let upstreamSignal = null;
  global.fetch = async (_url, init) => {
    upstreamSignal = init && init.signal;
    return delayedSse([CONTENT_LINE], [FIRST_TOKEN_MS * 10], upstreamSignal);
  };
  try {
    let runErr = null;
    const { gateway } = wire(OA_SLOT, (e) => { runErr = e; });
    const t0 = Date.now();
    const outcome = await Promise.race([
      collect(gateway).then(() => 'completed', (e) => `rejected: ${e && e.message}`),
      sleep(FIRST_TOKEN_MS * 4).then(() => 'still running'),
    ]);
    assert.match(outcome, /no response from model within \d+ s/, `got ${outcome}`);
    assert.ok(Date.now() - t0 >= FIRST_TOKEN_MS * 0.9, 'must not fail before the first-token limit');
    await sleep(100);
    assert.ok(runErr, 'the runner must throw');
    assert.equal(runErr.committed, false, 'nothing was published: not committed');
    assert.equal(upstreamSignal && upstreamSignal.aborted, true, 'the upstream request must be aborted');
    assert.ok(runErr.cause instanceof Error, 'the abort reason must be attached as cause');
    assert.equal(liveIntervals.size, 0, 'every interval must be cleared on the timeout path');
    assert.equal([...liveTimeouts].filter((h) => ftHandles.has(h)).length, 0, 'first-token timer must be cleared on the timeout path');
  } finally {
    global.setInterval = realSetInterval; global.clearInterval = realClearInterval;
    global.setTimeout = realSetTimeout; global.clearTimeout = realClearTimeout;
    global.fetch = realFetch;
  }
}

async function silenceAfterFirstChunkStillIdlesOut() {
  const realFetch = global.fetch;
  let upstreamSignal = null;
  global.fetch = async (_url, init) => {
    upstreamSignal = init && init.signal;
    return delayedSse([CONTENT_LINE, CONTENT_LINE], [20, FIRST_TOKEN_MS * 10], upstreamSignal);
  };
  try {
    const { gateway } = wire(OA_SLOT);
    const t0 = Date.now();
    const outcome = await Promise.race([
      collect(gateway).then(() => 'completed', (e) => `rejected: ${e && e.message}`),
      sleep(IDLE_MS * 6).then(() => 'still running'),
    ]);
    assert.match(outcome, /chat pool wait timeout/, `idle window must apply after the first byte (got ${outcome})`);
    assert.ok(Date.now() - t0 < IDLE_MS * 3, 'idle timeout should fire roughly after one idle window');
    await sleep(800);
    assert.equal(upstreamSignal && upstreamSignal.aborted, true, 'the timed-out turn must abort its upstream request');
  } finally {
    global.fetch = realFetch;
  }
}

async function noEndpointStillTimesOut() {
  const relay = new StreamRelay();
  // Never leased: the job is enqueued but no worker ever runs it.
  const gateway = new BalancerGateway({ enqueue: async () => 'job-none' }, relay, {}, {}, {});
  const t0 = Date.now();
  const outcome = await Promise.race([
    collect(gateway).then(() => 'completed', (e) => `rejected: ${e && e.message}`),
    sleep(IDLE_MS * 6).then(() => 'still running'),
  ]);
  assert.match(outcome, /chat pool wait timeout/);
  assert.ok(Date.now() - t0 < IDLE_MS * 3, 'must time out after POOL_WAIT_TIMEOUT_MS, not the first-token limit');
}

async function noLeakedTimersAfterRun() {
  const realSetInterval = global.setInterval;
  const realClearInterval = global.clearInterval;
  const realSetTimeout = global.setTimeout;
  const realClearTimeout = global.clearTimeout;
  const liveIntervals = new Set();
  const liveTimeouts = new Set();
  const firstTokenHandles = new Set();
  let sawFirstTokenTimer = false;
  const realFetch = global.fetch;
  global.fetch = async (_url, init) => delayedSse([CONTENT_LINE, FINISH_LINE, 'data: [DONE]\n\n'], [150, 5, 5], init && init.signal);
  try {
    const relay = new StreamRelay();
    const runner = new ChatRunner(new LlmClient(), relay);
    const started = [];
    global.setInterval = (fn, ms, ...a) => { const h = realSetInterval(fn, ms, ...a); liveIntervals.add(h); started.push(h); return h; };
    global.clearInterval = (h) => { liveIntervals.delete(h); return realClearInterval(h); };
    global.setTimeout = (fn, ms, ...a) => {
      const h = realSetTimeout(fn, ms, ...a);
      liveTimeouts.add(h);
      if (ms === FIRST_TOKEN_MS) { sawFirstTokenTimer = true; firstTokenHandles.add(h); }
      return h;
    };
    global.clearTimeout = (h) => { liveTimeouts.delete(h); return realClearTimeout(h); };
    await runner.run('job-t', OA_SLOT, null, { withTools: true, messages: MESSAGES, tools: TOOLS });
    assert.ok(started.length >= 1);
    assert.equal(liveIntervals.size, 0, 'every interval must be cleared on success');
    // The first-token timer (recognised by its delay) must have been cleared too.
    assert.ok(sawFirstTokenTimer, 'the first-token timer must exist during the run');
    assert.equal([...liveTimeouts].filter((h) => firstTokenHandles.has(h)).length, 0, 'first-token timer must be cleared on success');
  } finally {
    global.setInterval = realSetInterval;
    global.clearInterval = realClearInterval;
    global.setTimeout = realSetTimeout;
    global.clearTimeout = realClearTimeout;
    global.fetch = realFetch;
  }
}

async function noFailoverAfterCancel() {
  const relay = new StreamRelay();
  const slots = [{ id: 'a', provider: 'openai-compatible', baseUrl: 'http://a', model: 'm', timeoutMs: 1 }, { id: 'b', provider: 'openai-compatible', baseUrl: 'http://b', model: 'm', timeoutMs: 1 }];
  const allocator = { acquire: async (_p, f) => slots.find((s) => !(f && f.exclude && f.exclude.has(s.id))) ?? null, release() {} };
  const runs = [];
  const chatRunner = {
    run: async (jobId, slot) => { runs.push(slot.id); relay.cancel(jobId); throw new Error('provider 500'); },
  };
  const proc = new GatewayProcessor(allocator, { getDecryptedApiKey: async () => null }, {}, { recordSuccess() {}, recordFailure() {} }, { record: async () => {} }, relay, chatRunner);
  const events = [];
  relay.subscribe('job-f').subscribe({ next: (e) => events.push(e) });
  await proc.process({ id: 'job-f', token: 't', timestamp: Date.now(), data: { purpose: 'chat', payload: {} } });
  assert.deepEqual(runs, ['a'], 'a cancelled job must not fail over to another endpoint');
  assert.ok(events.some((e) => e.type === 'error'), 'the job still ends its relay stream');
}

// T-544: a cancelled turn says nothing about the endpoint — no health credit,
// no health penalty, and `cancelled` instead of `ok`/`error` in the usage stats.
function healthAndUsageHarness(run) {
  const relay = new StreamRelay();
  const slot = { id: 'a', provider: 'openai-compatible', baseUrl: 'http://a', model: 'm', timeoutMs: 1 };
  const allocator = {
    acquire: async (_p, f) => (f && f.exclude && f.exclude.has('a') ? null : slot),
    acquireEndpoint: async () => slot,
    inFlight: () => 0,
    release() {},
  };
  const health = { success: 0, failure: 0, recordSuccess() { this.success += 1; }, recordFailure() { this.failure += 1; } };
  const usage = [];
  const proc = new GatewayProcessor(allocator, { getDecryptedApiKey: async () => null }, {}, health, { record: async (r) => { usage.push(r.status); } }, relay, { run: (jobId) => run(relay, jobId) });
  return { relay, health, usage, proc };
}

async function cancelledTurnCountsAsCancelled() {
  // The runner ends a cancelled turn normally (break on the flag → `done`).
  const { relay, health, usage, proc } = healthAndUsageHarness(async (r, jobId) => {
    r.cancel(jobId);
    r.publish(jobId, { type: 'done', usage: {} });
  });
  relay.subscribe('job-c').subscribe({ next: () => {} });
  await proc.process({ id: 'job-c', token: 't', timestamp: Date.now(), data: { purpose: 'chat', payload: {} } });
  assert.deepEqual(usage, ['cancelled'], 'a cancelled turn was recorded as ok');
  assert.equal(health.success, 0, 'a cancelled turn credited the endpoint');
  assert.equal(health.failure, 0);
}

async function errorWithCancelDoesNotMarkDown() {
  const { relay, health, usage, proc } = healthAndUsageHarness(async (r, jobId) => {
    r.cancel(jobId);
    const e = new Error('socket hang up');
    e.committed = true; // even after streamed output
    throw e;
  });
  const events = [];
  relay.subscribe('job-e').subscribe({ next: (e) => events.push(e) });
  await proc.process({ id: 'job-e', token: 't', timestamp: Date.now(), data: { purpose: 'chat', payload: {} } });
  assert.equal(health.failure, 0, 'an error coinciding with the cancel marked the endpoint down');
  assert.deepEqual(usage, ['cancelled']);
  assert.ok(events.some((e) => e.type === 'error' && e.status === 499), 'the job must end with 499');
}

async function realErrorStillCounts() {
  const { relay, health, usage, proc } = healthAndUsageHarness(async () => { throw new Error('provider 500'); });
  relay.subscribe('job-r').subscribe({ next: () => {} });
  await proc.process({ id: 'job-r', token: 't', timestamp: Date.now(), data: { purpose: 'chat', payload: {} } });
  // One failure per attempt (T-559: three attempts on the only endpoint).
  assert.equal(health.failure, CHAT_ATTEMPTS_PER_ENDPOINT, 'a real provider error no longer counts');
  assert.deepEqual(usage, Array(CHAT_ATTEMPTS_PER_ENDPOINT).fill('error'));
}

// ---------- T-559: chat retries ----------

const SLOT_DEF = (id) => ({ id, provider: 'openai-compatible', baseUrl: `http://${id}`, model: 'm', concurrency: 1, timeoutMs: 1, visionCapable: false });

/**
 * Real EndpointAllocator + LlmHealthService over a fake registry; `run(relay,
 * jobId, slot, n)` plays the runner (n = 1-based call number).
 */
function retryHarness(run, ids = ['a'], health = new LlmHealthService()) {
  const relay = new StreamRelay();
  const registry = { calls: 0, ids, failNext: 0 };
  const endpoints = {
    listForPool: async () => {
      registry.calls += 1;
      if (registry.failNext > 0) { registry.failNext -= 1; throw new Error('mongo failover'); }
      return registry.ids.map(SLOT_DEF);
    },
    getDecryptedApiKey: async () => null,
  };
  const allocator = new EndpointAllocator(endpoints, health);
  const runs = [];
  const usage = [];
  const chatRunner = { run: async (jobId, slot) => { runs.push(slot.id); return run(relay, jobId, slot, runs.length); } };
  const proc = new GatewayProcessor(allocator, endpoints, {}, health, { record: async (r) => { usage.push(r.status); } }, relay, chatRunner);
  const events = [];
  const subscribe = (jobId, onEvent) => relay.subscribe(jobId).subscribe({ next: (e) => { events.push(e); onEvent?.(e); } });
  const processJob = (jobId, purpose = 'chat') => proc.process({ id: jobId, token: 't', timestamp: Date.now(), data: { purpose, payload: {} } });
  return { relay, allocator, health, runs, usage, events, subscribe, processJob, registry };
}
const retriesOf = (events) => events.filter((e) => e.type === 'retry');

async function threeAttemptsThenError() {
  const h = retryHarness(async (_r, _j, _s, n) => { throw new Error(`no response ${n}`); });
  h.subscribe('job-3');
  await h.processJob('job-3');
  assert.equal(CHAT_ATTEMPTS_PER_ENDPOINT, 3);
  assert.deepEqual(h.runs, ['a', 'a', 'a'], 'three attempts on the only endpoint');
  assert.deepEqual(retriesOf(h.events).map((e) => [e.attempt, e.maxAttempts, e.failover]), [[2, 3, false], [3, 3, false]]);
  assert.equal(retriesOf(h.events)[0].reason, 'no response 1');
  const errors = h.events.filter((e) => e.type === 'error');
  assert.equal(errors.length, 1, 'exactly one final error');
  assert.equal(errors[0].status, 502);
  assert.equal(errors[0].message, 'no response 3', 'the final error is the last attempt\'s');
  assert.deepEqual(h.usage, ['error', 'error', 'error']);
  assert.equal(h.allocator.inFlight('a'), 0, 'every slot released');
}

async function successOnSecondAttempt() {
  const h = retryHarness(async (r, jobId, _s, n) => {
    if (n === 1) throw new Error('first byte timeout');
    r.publish(jobId, { type: 'chat_event', event: { type: 'content', delta: 'hi' } });
    r.publish(jobId, { type: 'done', usage: {} });
  });
  h.subscribe('job-2');
  await h.processJob('job-2');
  assert.deepEqual(h.runs, ['a', 'a']);
  assert.equal(retriesOf(h.events).length, 1);
  assert.ok(!h.events.some((e) => e.type === 'error'), JSON.stringify(h.events));
  assert.ok(h.events.some((e) => e.type === 'done'));
  assert.deepEqual(h.usage, ['error', 'ok']);
  assert.equal(h.health.isHealthy('a'), true);
  assert.equal(h.allocator.inFlight('a'), 0);
}

async function noRetryAfterCancelDuringPause() {
  process.env.LLM_CHAT_RETRY_DELAY_MS = '300';
  try {
    const h = retryHarness(async () => { throw new Error('provider 500'); });
    // The client goes away while the retry pause runs.
    h.subscribe('job-p', (e) => { if (e.type === 'retry') h.relay.cancel('job-p'); });
    const t0 = Date.now();
    await h.processJob('job-p');
    assert.deepEqual(h.runs, ['a'], 'no attempt after the cancel');
    assert.ok(Date.now() - t0 < 1000, 'the pause ends early on cancel');
    assert.ok(h.events.some((e) => e.type === 'error' && e.status === 499), JSON.stringify(h.events));
  } finally {
    process.env.LLM_CHAT_RETRY_DELAY_MS = '20';
  }
}

async function noRetryAfterCancelledAttempt() {
  const h = retryHarness(async (r, jobId) => { r.cancel(jobId); throw new Error('aborted'); });
  h.subscribe('job-ca');
  await h.processJob('job-ca');
  assert.deepEqual(h.runs, ['a']);
  assert.equal(retriesOf(h.events).length, 0);
}

async function noRetryAfterCommittedOutput() {
  const h = retryHarness(async (r, jobId) => {
    r.publish(jobId, { type: 'chat_event', event: { type: 'content', delta: 'half' } });
    const e = new Error('socket hang up');
    e.committed = true;
    throw e;
  });
  h.subscribe('job-co');
  await h.processJob('job-co');
  assert.deepEqual(h.runs, ['a'], 'streamed output must not be repeated');
  assert.equal(retriesOf(h.events).length, 0);
  assert.ok(h.events.some((e) => e.type === 'error' && e.status === 502));
}

async function healthCircuitDoesNotCutSequence() {
  const health = new LlmHealthService();
  // Two failures from other jobs: this job's first failure opens the circuit.
  health.recordFailure('a');
  health.recordFailure('a');
  const h = retryHarness(async (r, jobId, _s, n) => {
    if (n < 3) throw new Error(`down ${n}`);
    r.publish(jobId, { type: 'done', usage: {} });
  }, ['a'], health);
  h.subscribe('job-h');
  await h.processJob('job-h');
  assert.deepEqual(h.runs, ['a', 'a', 'a'], 'an open circuit must not end the job\'s own retries');
  assert.ok(h.events.some((e) => e.type === 'done'));
  assert.equal(health.isHealthy('a'), true, 'the success closes the circuit again');
  assert.equal(h.allocator.inFlight('a'), 0);
}

async function failoverAfterThreeAttempts() {
  const h = retryHarness(async (r, jobId, slot) => {
    if (slot.id === 'a') throw new Error('a is down');
    r.publish(jobId, { type: 'done', usage: {} });
  }, ['a', 'b']);
  h.subscribe('job-fo');
  await h.processJob('job-fo');
  assert.deepEqual(h.runs, ['a', 'a', 'a', 'b']);
  assert.deepEqual(retriesOf(h.events).map((e) => [e.attempt, e.failover]), [[2, false], [3, false], [1, true]]);
  assert.ok(h.events.some((e) => e.type === 'done'));
}

async function embeddingStaysSingleAttempt() {
  // Embedding goes through client.embed, not the chat runner.
  const relay = new StreamRelay();
  const endpoints = { listForPool: async () => [SLOT_DEF('a')], getDecryptedApiKey: async () => null };
  const health = new LlmHealthService();
  let calls = 0;
  const client = { embed: async () => { calls += 1; throw new Error('embed down'); } };
  const p = new GatewayProcessor(new EndpointAllocator(endpoints, health), endpoints, client, health, { record: async () => {} }, relay, {});
  const events = [];
  relay.subscribe('job-emb').subscribe({ next: (e) => events.push(e) });
  await p.process({ id: 'job-emb', token: 't', timestamp: Date.now(), data: { purpose: 'embedding', payload: { text: 'x' } } });
  assert.equal(calls, 1, 'embedding keeps one attempt per endpoint');
  assert.equal(retriesOf(events).length, 0);
  assert.ok(events.some((e) => e.type === 'error' && e.status === 502));
}

async function busyEndpointIsWaitedFor() {
  let heldUntil = 0;
  let callsBefore = 0;
  const h = retryHarness(async (r, jobId, _s, n) => {
    if (n === 1) throw new Error('first try failed');
    r.publish(jobId, { type: 'done', usage: {} });
  });
  // Another job takes the only slot right after the release, for 300 ms.
  h.subscribe('job-b', (e) => {
    if (e.type !== 'retry') return;
    void h.allocator.acquireEndpoint('chat', 'a').then((slot) => {
      assert.equal(typeof slot, 'object', 'the slot must be free after the failed attempt');
      heldUntil = Date.now() + 1200;
      callsBefore = h.registry.calls;
      setTimeout(() => h.allocator.release('a'), 1200);
    });
  });
  await h.processJob('job-b');
  assert.deepEqual(h.runs, ['a', 'a']);
  assert.ok(Date.now() >= heldUntil, 'the retry waited for the busy slot');
  // ~5 polls while busy, but the registry is only asked when the slot count drops.
  assert.ok(h.registry.calls - callsBefore <= 3, `registry asked ${h.registry.calls - callsBefore} times while waiting`);
  assert.deepEqual(h.usage, ['error', 'ok'], 'waiting for a busy slot is not a failure');
  assert.ok(h.events.some((e) => e.type === 'done'));
  assert.equal(h.allocator.inFlight('a'), 0);
}

function classifiesErrors() {
  const invalidUrl = new TypeError('Failed to parse URL from nope');
  invalidUrl.cause = { code: 'ERR_INVALID_URL' };
  const network = new TypeError('fetch failed');
  network.cause = { code: 'ECONNREFUSED' };
  for (const [err, transient] of [
    [new LlmHttpError('x', 400), false], [new LlmHttpError('x', 401), false], [new LlmHttpError('x', 403), false],
    [new LlmHttpError('x', 404), false], [new LlmHttpError('x', 422), false],
    [new LlmConfigError('Anthropic-Provider benötigt einen API-Key'), false], [invalidUrl, false],
    [new LlmHttpError('x', 408), true], [new LlmHttpError('x', 429), true], [new LlmHttpError('x', 500), true],
    [new LlmHttpError('x', 503), true], [network, true], [new Error('no response from model within 290 s'), true],
  ]) {
    assert.equal(isTransientLlmError(err), transient, `${err.name} ${err.status ?? err.message}`);
  }
}

async function attemptsFor(makeErr, ids = ['a']) {
  const h = retryHarness(async () => { throw makeErr(); }, ids);
  h.subscribe('job-k');
  await h.processJob('job-k');
  return h;
}

async function deterministicErrorsAreNotRetried() {
  for (const make of [
    () => new LlmHttpError('OpenAI-protocol API failed (400): context length exceeded', 400),
    () => new LlmHttpError('OpenAI-protocol API failed (401): bad key', 401),
    () => new LlmConfigError('OpenAI-Provider benötigt einen API-Key'),
  ]) {
    const h = await attemptsFor(make);
    assert.deepEqual(h.runs, ['a'], `${make().message}: exactly one attempt`);
    assert.equal(retriesOf(h.events).length, 0, 'no retry event');
    assert.ok(h.events.some((e) => e.type === 'error' && e.status === 502));
    assert.equal(h.health.isHealthy('a'), true, 'one failure, as before T-559, does not open the circuit');
  }
  // Fails over right away (one attempt per endpoint, as before).
  const two = await attemptsFor(() => new LlmHttpError('x (400)', 400), ['a', 'b']);
  assert.deepEqual(two.runs, ['a', 'b']);
}

async function transientErrorsAreRetried() {
  for (const make of [
    () => new LlmHttpError('x (429)', 429),
    () => new LlmHttpError('x (408)', 408),
    () => new LlmHttpError('x (503)', 503),
    () => { const e = new TypeError('fetch failed'); e.cause = { code: 'ECONNREFUSED' }; return e; },
    () => new Error('no response from model within 290 s'),
  ]) {
    const h = await attemptsFor(make);
    assert.deepEqual(h.runs, ['a', 'a', 'a'], `${make().message}: three attempts`);
  }
}

async function endpointGoneDuringRetry() {
  // The endpoint is disabled while its first attempt runs.
  const h = retryHarness(async () => { h.registry.ids = []; throw new Error('first try failed'); });
  h.subscribe('job-gone');
  await h.processJob('job-gone');
  assert.deepEqual(h.runs, ['a'], 'the planned attempt cannot start');
  const err = h.events.find((e) => e.type === 'error');
  assert.ok(err && /nicht mehr verfügbar/.test(err.message), `final error names the reason: ${JSON.stringify(err)}`);
}

async function registryErrorDuringWaitDoesNotRestart() {
  const h = retryHarness(async (r, jobId, _s, n) => {
    if (n === 1) { h.registry.failNext = 2; throw new Error('first try failed'); }
    r.publish(jobId, { type: 'done', usage: {} });
  });
  h.subscribe('job-mf');
  await h.processJob('job-mf'); // must resolve, not reject (a rejection restarts the BullMQ job)
  assert.deepEqual(h.runs, ['a', 'a']);
  assert.ok(h.events.some((e) => e.type === 'done'));
}

async function acquireErrorAfterAttemptEndsTurn() {
  const h = retryHarness(async () => { h.registry.failNext = 100; throw new LlmHttpError('x (400)', 400); }, ['a', 'b']);
  h.subscribe('job-ae');
  await h.processJob('job-ae'); // resolves with an error event instead of throwing
  assert.deepEqual(h.runs, ['a']);
  const err = h.events.find((e) => e.type === 'error');
  assert.ok(err && err.status === 502 && /mongo failover/.test(err.message), JSON.stringify(err));
}

async function retryReachesClientAndPauseStaysAlive() {
  // Pause longer than the gateway idle window: only the processor's own
  // liveness keeps the turn open.
  process.env.LLM_CHAT_RETRY_DELAY_MS = String(IDLE_MS * 2);
  try {
    const h = retryHarness(async (r, jobId, _s, n) => {
      if (n === 1) throw new Error('no response from model within 290 s');
      r.publish(jobId, { type: 'chat_event', event: { type: 'content', delta: 'hi' } });
      r.publish(jobId, { type: 'done', usage: {} });
    });
    let n = 0;
    const queue = { enqueue: async () => { const id = `job-g${++n}`; setImmediate(() => { void h.processJob(id); }); return id; } };
    const gateway = new BalancerGateway(queue, h.relay, {}, {}, {});
    const retries = [];
    const events = [];
    for await (const ev of gateway.runChat({ withTools: true, messages: MESSAGES, tools: TOOLS, temperature: 0, maxTokens: 100, onRetry: (i) => retries.push(i) })) events.push(ev);
    assert.deepEqual(retries, [{ attempt: 2, maxAttempts: 3, reason: 'no response from model within 290 s', failover: false }]);
    assert.ok(events.some((e) => e.type === 'content' && e.delta === 'hi'), JSON.stringify(events));
    assert.ok(!events.some((e) => e.type === 'retry'), 'retry is reported via onRetry, not as a model event');
  } finally {
    process.env.LLM_CHAT_RETRY_DELAY_MS = '20';
  }
}

async function okTurnStillCounts() {
  const { relay, health, usage, proc } = healthAndUsageHarness(async (r, jobId) => { r.publish(jobId, { type: 'done', usage: {} }); });
  relay.subscribe('job-o').subscribe({ next: () => {} });
  await proc.process({ id: 'job-o', token: 't', timestamp: Date.now(), data: { purpose: 'chat', payload: {} } });
  assert.equal(health.success, 1);
  assert.deepEqual(usage, ['ok']);
}

(async () => {
  const cases = [
    ['a cancelled turn is recorded as cancelled, no health credit (T-544)', cancelledTurnCountsAsCancelled],
    ['an error coinciding with a cancel does not mark the endpoint down (T-544)', errorWithCancelDoesNotMarkDown],
    ['a real provider error still counts against the endpoint', realErrorStillCounts],
    ['a normal turn still counts as ok', okTurnStillCounts],
    ['chat: three attempts on the endpoint, then the error (T-559)', threeAttemptsThenError],
    ['chat: success on the second attempt (T-559)', successOnSecondAttempt],
    ['chat: no retry once the client cancels during the pause (T-559)', noRetryAfterCancelDuringPause],
    ['chat: no retry after a cancelled attempt (T-559)', noRetryAfterCancelledAttempt],
    ['chat: no retry after committed output (T-559)', noRetryAfterCommittedOutput],
    ['chat: an open health circuit does not cut the retries short (T-559)', healthCircuitDoesNotCutSequence],
    ['chat: failover to the next endpoint after three attempts (T-559)', failoverAfterThreeAttempts],
    ['embedding keeps a single attempt per endpoint (T-559)', embeddingStaysSingleAttempt],
    ['chat: a busy endpoint is waited for on retry, not counted (T-559)', busyEndpointIsWaitedFor],
    ['chat: the client sees the retry and the pause outlives the idle window (T-559)', retryReachesClientAndPauseStaysAlive],
    ['error classification: 4xx/config permanent, 408/429/5xx/network/timeout transient', classifiesErrors],
    ['chat: 400/401/missing key -> one attempt, no retry (T-559)', deterministicErrorsAreNotRetried],
    ['chat: 429/408/5xx/network/timeout -> three attempts (T-559)', transientErrorsAreRetried],
    ['chat: endpoint gone before the retry -> clear reason, no restart (T-559)', endpointGoneDuringRetry],
    ['chat: a registry error while waiting does not restart the job (T-559)', registryErrorDuringWaitDoesNotRestart],
    ['chat: an acquire error after an attempt ends the turn instead of restarting it (T-559)', acquireErrorAfterAttemptEndsTurn],
    ['openai tool call streaming longer than the idle window', () => slowToolCallDoesNotIdleOut('openai-compatible', openAiToolChunks(20))],
    ['anthropic tool call streaming longer than the idle window', () => slowToolCallDoesNotIdleOut('anthropic', anthropicToolChunks(20))],
    ['cancel aborts the upstream request and frees the worker', cancelAbortsUpstream],
    ['cancel seen between content events aborts the upstream request', cancelMidStreamAbortsUpstream],
    ['a keep-alive-only stream hits the first-token limit', keepAliveOnlyStreamStillTimesOut],
    ['progress interval is clamped below the idle window', progressIntervalIsClamped],
    ['no failover once the job is cancelled', noFailoverAfterCancel],
    ['silence before the first byte outlives the idle window', silentBeforeFirstByteSurvivesIdleWindow],
    ['silence beyond the first-token limit fails (not committed, upstream aborted)', silentBeyondFirstTokenLimitFails],
    ['silence after the first chunk still hits the idle timeout', silenceAfterFirstChunkStillIdlesOut],
    ['no endpoint still times out after POOL_WAIT_TIMEOUT_MS', noEndpointStillTimesOut],
    ['no timer outlives a finished run', noLeakedTimersAfterRun],
  ];
  let failed = 0;
  for (const [name, fn] of cases) {
    try { await fn(); console.log(`ok   ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}\n     ${e && e.message}`); }
  }
  if (failed) { console.error(`${failed} failing`); process.exit(1); }
  console.log('all balancer chat liveness checks passed');
  process.exit(0);
})();
