#!/usr/bin/env node
/*
 * Workspace agent chat, Task 4: the IDE agent in the server-side tool loop.
 * - IDE sessions get ws_* (bound to the session's workspace), other sessions not
 * - per call: ws_* write tools pause only in mode `confirm` and when the
 *   workspace's allow list does not cover the call; other write tools pause as before
 * - server-side preview in `tool_confirm`, pinned hash, resume, "always allow"
 * - `workspace_changed`, `proposal_expired`, abort reaches ws_exec
 * - Stop: a client disconnect over a REAL HTTP connection (express body parser,
 *   fetch + AbortController) stops the loop before any further tool runs
 *
 * Drives `ChatController.sendMessage` / `resumeTool` with a scripted fake LLM,
 * the real `ChatToolsService.execute` routing and the real `WorkspaceAgentTools`
 * over a temp directory (local stand-in session). No database, no network.
 * Loads from dist/; run `npm run build` first.
 */
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { EventEmitter } = require('node:events');
const assert = require('node:assert/strict');

function loadCompiled(rel) {
  const abs = path.resolve(__dirname, '..', 'dist', rel);
  try { return require(abs); } catch (err) {
    console.error(`Failed to load ${abs}. Run \`npm run build\` first.`);
    console.error(err.message);
    process.exit(2);
  }
}
const nm = (m) => require(path.resolve(__dirname, '..', 'node_modules', m));
require(path.resolve(__dirname, '..', 'node_modules', 'reflect-metadata'));

const { WorkspaceAgentTools, WORKSPACE_AGENT_TOOLS } = loadCompiled('chat/workspace-agent-tools.js');
const { ChatToolsService } = loadCompiled('chat/chat-tools.js');
const { ChatController } = loadCompiled('chat/chat.controller.js');
const { ChatTurnLocks, turnLockKey } = loadCompiled('chat/chat-turn-lock.js');
const { createFakeTurnLockRedis } = require('./fake-turn-lock-redis.cjs');
const { parseCodeRefs } = loadCompiled('chat/code-refs.js');
const { WorkspacesService } = loadCompiled('workspaces/workspaces.service.js');
const { RemoteError } = loadCompiled('workspaces/fs/remote-session.js');
const { SshFsBackend } = loadCompiled('workspaces/fs/ssh-fs-backend.js');
const { createLocalRemoteSession } = require('./lib/local-remote-session.cjs');
const mongoose = nm('mongoose');
const { NotFoundException } = nm('@nestjs/common');

let failures = 0, total = 0;
async function check(label, fn) {
  total += 1;
  try { await fn(); console.log(`ok  ${label}`); }
  catch (err) { failures += 1; console.error(`FAIL ${label}\n    ${err && err.stack ? err.stack : err}`); }
}
const oid = () => new mongoose.Types.ObjectId();
const USER_ID = oid().toString();
const ADMIN = { userId: USER_ID, username: 'u', role: 'admin' };
const LIMITS = { editorMaxBytes: 1024 * 1024, downloadMaxBytes: 2 * 1024 ** 3 };
const tmpRoots = [];

/**
 * One environment: a workspace on a temp dir, a chat session, a fake LLM that
 * answers each `streamChatWithTools` call with the next scripted round.
 */
function makeEnv(opts = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'dg-agentloop-'));
  tmpRoots.push(base);
  const root = path.join(base, 'srv');
  fs.mkdirSync(root);
  const fake = createLocalRemoteSession(base, RemoteError);
  const projectId = oid();
  const wsId = oid();
  const wsDoc = {
    _id: wsId, projectId, name: 'w', status: 'active', location: 'container',
    agentMode: opts.agentMode ?? 'confirm', agentAllow: opts.agentAllow ?? [],
    ...(opts.agentToolSets !== undefined ? { agentToolSets: opts.agentToolSets } : {}),
  };
  const otherWsId = oid();
  const otherWs = { ...wsDoc, _id: otherWsId, agentAllow: [] };
  const docs = new Map([[String(wsId), wsDoc], [String(otherWsId), otherWs]]);

  // Real WorkspacesService.addAgentAllow over a fake model (same path as POST agent-allow).
  const workspaces = Object.create(WorkspacesService.prototype);
  workspaces.findById = async (id) => {
    const ws = docs.get(String(id));
    if (!ws) throw new NotFoundException(`Workspace ${id} not found`);
    return ws;
  };
  workspaces.touchThrottled = () => {};
  const allowAdds = [];
  workspaces.workspaceModel = {
    findOneAndUpdate: (filter, update) => ({
      exec: async () => {
        const ws = docs.get(String(filter._id));
        allowAdds.push(update.$push.agentAllow);
        ws.agentAllow = [...ws.agentAllow, update.$push.agentAllow];
        return ws;
      },
    }),
  };

  const backends = {
    for: async () => new SshFsBackend(root, (fn) => fn(fake.session), () => undefined, { uploadMaxBytes: 1 << 20 }),
  };
  const agentTools = new WorkspaceAgentTools(
    workspaces, backends, { resolve: async () => null }, { get: async () => LIMITS }, { create: async () => undefined },
  );
  const tools = Object.create(ChatToolsService.prototype);
  tools.logger = { warn() {}, debug() {} };
  tools.workspaceAgentTools = agentTools;
  const otherExecuted = [];
  const realExecute = tools.execute;
  tools.execute = async function (name, args, ctx, allowlist, pinned) {
    // Outside the allowlist the real routing refuses before touching anything.
    if (name.startsWith('ws_') || !allowlist.includes(name)) return realExecute.call(this, name, args, ctx, allowlist, pinned);
    otherExecuted.push(name);
    return { success: true, result: { ok: true } };
  };

  const rounds = [...(opts.rounds ?? [])];
  const llmCalls = [];
  const llm = {
    isEnabled: async () => true,
    getOptions: async () => ({
      enabled: true, toolsEnabled: true, topK: 3, historyLimit: 10, toolsMaxIterations: 10,
      toolsAllowlist: opts.allowlist ?? [...WORKSPACE_AGENT_TOOLS, 'todo_create', 'todo_list'],
    }),
    async *streamChatWithTools(conversation, toolDefs, o) {
      llmCalls.push({ conversation: conversation.map((m) => ({ ...m })), tools: toolDefs.map((t) => t.function.name), signal: o?.signal });
      const round = rounds.shift() ?? [{ type: 'content', delta: 'fertig' }, { type: 'finish', reason: 'stop' }];
      // A function round is an async generator: it can wait before yielding (a slow model).
      if (typeof round === 'function') { yield* round(); return; }
      for (const ev of round) yield ev;
    },
  };
  const session = {
    _id: oid(), projectId, messages: [],
    ...(opts.ide === false ? {} : { ideAgent: true, workspaceId: wsId }),
  };
  const appended = [];
  const chatService = {
    findById: async () => session,
    appendMessage: async (id, m) => { appended.push(m); },
    autoTitle: async () => undefined,
  };
  const contextCalls = [];
  const context = {
    build: async (owner, content, history, o) => {
      contextCalls.push(o);
      if (opts.contextDelayMs) await new Promise((r) => setTimeout(r, opts.contextDelayMs));
      return { messages: [{ role: 'user', content }], contextRefs: [], images: undefined };
    },
  };
  const activity = { record: async () => undefined };
  const redis = createFakeTurnLockRedis();
  const c = new ChatController(chatService, llm, context, tools, {}, {}, workspaces, activity, {}, new ChatTurnLocks(async () => redis, { warn() {} }));
  return {
    c, root, redis, fake, wsDoc, otherWs, session, llmCalls, allowAdds, otherExecuted, appended, contextCalls, rounds,
    f: (rel) => path.join(root, rel),
  };
}

function fakeReq(user = ADMIN) {
  const req = new EventEmitter();
  req.user = user;
  req.apiKey = undefined;
  return req;
}

function fakeRes() {
  const res = Object.assign(new EventEmitter(), {
    events: [], ended: false, headers: {}, destroyed: false,
    get writableEnded() { return this.ended; },
    setHeader(k, v) { this.headers[k] = v; },
    flushHeaders() {},
    write(chunk) {
      for (const line of String(chunk).split('\n')) {
        if (line.startsWith('data: ')) res.events.push(JSON.parse(line.slice(6)));
      }
    },
    end() { this.ended = true; },
  });
  return res;
}

const tc = (id, name, args) => ({ type: 'tool_call', id, name, arguments: JSON.stringify(args) });
const round = (...calls) => [...calls, { type: 'finish', reason: 'tool_calls' }];
const ofType = (res, type) => res.events.filter((e) => e.type === type);

async function send(env, content = 'go', req = fakeReq(), res = fakeRes()) {
  await env.c.sendMessage(String(env.session._id), { content, workspaceId: String(env.otherWs._id) }, req, res);
  return res;
}
async function resume(env, body, req = fakeReq()) {
  const res = fakeRes();
  await env.c.resumeTool(String(env.session._id), body, req, res);
  return res;
}
/** The tool message the LLM got for a call id, in the last LLM call. */
function toolMessage(env, id) {
  const last = env.llmCalls[env.llmCalls.length - 1];
  return last.conversation.find((m) => m.role === 'tool' && m.tool_call_id === id);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** A model that answers after `ms` — and ignores the abort signal while doing so. */
const delayed = (ms, events) => async function* () { await sleep(ms); for (const ev of events) yield ev; };

/**
 * Runs one controller call behind a real HTTP server (express + json body
 * parser, as in Nest) and a real fetch client. The client aborts when
 * `abortWhen(event)` matches or after `abortAfterMs`; the handler is awaited
 * to its end, so everything it still did after the disconnect is visible.
 */
async function overHttp(call, body, { abortWhen, abortAfterMs } = {}) {
  const express = nm('express');
  const app = express();
  app.use(express.json());
  let handler;
  app.post('/t', (req, res) => {
    req.user = ADMIN;
    req.apiKey = undefined;
    handler = call(req, res);
    handler.catch(() => { if (!res.writableEnded) res.end(); });
  });
  const srv = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const events = [];
  try {
    const ac = new AbortController();
    if (abortAfterMs !== undefined) setTimeout(() => ac.abort(), abortAfterMs);
    try {
      const resp = await fetch(`http://127.0.0.1:${srv.address().port}/t`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: ac.signal,
      });
      const reader = resp.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const parts = buf.split('\n\n');
        buf = parts.pop();
        let stop = false;
        for (const part of parts) {
          if (!part.startsWith('data: ')) continue;
          const ev = JSON.parse(part.slice(6));
          events.push(ev);
          if (abortWhen && abortWhen(ev)) stop = true;
        }
        if (stop) { ac.abort(); break; }
      }
    } catch (err) {
      if (err.name !== 'AbortError') throw err;
    }
    // Give the server time to see the FIN, then wait for the handler to finish.
    while (!handler) await sleep(5);
    await handler;
  } finally {
    srv.closeAllConnections();
    srv.close();
  }
  return events;
}
const storedCalls = (env) => env.appended.filter((m) => m.role === 'assistant').flatMap((m) => m.toolCalls ?? []).map((t) => t.id);
const GREET = 'function greet(name) {\n  return "Hallo " + name;\n}\n';
const EDIT = { path: 'greet.js', oldText: '"Hallo " + name', newText: '"Hallo " + name + "!"' };

async function main() {
  await check('non-IDE session: no ws_* offered; ws_* call errors without asking', async () => {
    const env = makeEnv({ ide: false, rounds: [round(tc('w1', 'ws_write', { path: 'a.txt', content: 'x' }))] });
    const res = await send(env);
    assert.ok(!env.llmCalls[0].tools.some((n) => n.startsWith('ws_')), env.llmCalls[0].tools.join(','));
    assert.ok(env.llmCalls[0].tools.includes('todo_list'));
    assert.equal(ofType(res, 'tool_confirm').length, 0);
    assert.ok(!fs.existsSync(env.f('a.txt')));
    assert.match(toolMessage(env, 'w1').content, /only available in the IDE agent/);
    // The message's workspaceId is the context hint for normal sessions (unchanged).
    assert.equal(String(env.contextCalls[0].activeWorkspace._id), String(env.otherWs._id));
  });

  await check('codeRefs: IDE session accepts refs without text; stored + sent to the LLM', async () => {
    const env = makeEnv({ rounds: [[{ type: 'content', delta: 'hi' }, { type: 'finish', reason: 'stop' }]] });
    const refs = [{ kind: 'selection', path: 'src/a.ts', startLine: 2, endLine: 3, text: 'const x = 1;' }];
    const res = fakeRes();
    await env.c.sendMessage(String(env.session._id), { content: '', codeRefs: refs }, fakeReq(), res);
    assert.equal(ofType(res, 'done').length, 1, JSON.stringify(res.events));
    const lastUser = env.llmCalls[0].conversation.filter((m) => m.role === 'user').pop();
    assert.match(lastUser.content, /src\/a\.ts/);
    assert.match(lastUser.content, /const x = 1;/);
    assert.equal(lastUser.content.split('[Attached by the user from the workspace').length - 1, 1);
    assert.equal(env.contextCalls[0].ragQuery, 'src/a.ts');
    const stored = env.appended.find((m) => m.role === 'user');
    assert.equal(stored.content, '');
    assert.equal(stored.codeRefs.length, 1);
  });

  await check('codeRefs: rejected for non-IDE sessions, bad refs, empty message; prepare rejects too', async () => {
    const rejects = async (env, body, re) => {
      await assert.rejects(env.c.sendMessage(String(env.session._id), body, fakeReq(), fakeRes()),
        (e) => e.getStatus?.() === 400 && re.test(String(e.message)));
      assert.equal(env.appended.length, 0);
    };
    const file = [{ kind: 'file', path: 'a.ts' }];
    await rejects(makeEnv({ ide: false }), { content: 'x', codeRefs: file }, /only supported in IDE agent sessions/);
    await rejects(makeEnv({}), { content: '' }, /content is required/);
    const many = Array.from({ length: 11 }, (_, i) => ({ kind: 'file', path: `f${i}.ts` }));
    const bad = parseCodeRefs(many);
    assert.equal(bad.ok, false);
    await rejects(makeEnv({}), { content: 'x', codeRefs: many }, new RegExp(bad.error.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    const env = makeEnv({});
    await assert.rejects(env.c.prepareMessage(String(env.session._id), { content: 'x', codeRefs: file }, fakeReq()),
      (e) => e.getStatus?.() === 400 && /only supported in IDE agent sessions/.test(String(e.message)));
  });

  await check('codeRefs: ragQuery is the typed text; unset without refs', async () => {
    const env = makeEnv({});
    await env.c.sendMessage(String(env.session._id), { content: ' frage ', codeRefs: [{ kind: 'file', path: 'a.ts' }] }, fakeReq(), fakeRes());
    assert.equal(env.contextCalls[0].ragQuery, 'frage');
    const env2 = makeEnv({});
    await send(env2);
    assert.equal(env2.contextCalls[0].ragQuery, undefined);
  });

  await check('IDE session: ws_* offered; context hint from the session, message workspaceId ignored', async () => {
    const env = makeEnv({ rounds: [[{ type: 'content', delta: 'hi' }, { type: 'finish', reason: 'stop' }]] });
    await send(env);
    for (const t of WORKSPACE_AGENT_TOOLS) assert.ok(env.llmCalls[0].tools.includes(t), t);
    assert.equal(String(env.contextCalls[0].activeWorkspace._id), String(env.wsDoc._id));
  });

  await check('confirm: tool_confirm with file preview + suggestions, nothing written', async () => {
    const env = makeEnv({ rounds: [round(tc('w1', 'ws_write', { path: 'a.txt', content: 'neu' }))] });
    fs.writeFileSync(env.f('a.txt'), 'alt');
    const res = await send(env);
    const [confirm] = ofType(res, 'tool_confirm');
    assert.ok(confirm, JSON.stringify(res.events));
    assert.equal(confirm.id, 'w1');
    assert.equal(confirm.preview.kind, 'file');
    assert.equal(confirm.preview.before, 'alt');
    assert.equal(confirm.preview.after, 'neu');
    assert.deepEqual(confirm.allowSuggestions, [{ kind: 'files.write' }]);
    assert.equal(fs.readFileSync(env.f('a.txt'), 'utf8'), 'alt');
    assert.equal(ofType(res, 'done').length, 0);
    assert.equal(res.ended, true);
  });

  await check('resume approved -> written + workspace_changed; LLM continues', async () => {
    const env = makeEnv({ rounds: [round(tc('w1', 'ws_write', { path: 'a.txt', content: 'neu' }))] });
    await send(env);
    const res = await resume(env, { callId: 'w1', approved: true });
    assert.equal(fs.readFileSync(env.f('a.txt'), 'utf8'), 'neu');
    assert.deepEqual(ofType(res, 'workspace_changed'), [{ type: 'workspace_changed', paths: ['a.txt'] }]);
    assert.equal(ofType(res, 'done').length, 1);
    assert.match(toolMessage(env, 'w1').content, /"hash"/);
  });

  await check('resume rejected -> nothing written, LLM learns "rejected"', async () => {
    const env = makeEnv({ rounds: [round(tc('w1', 'ws_write', { path: 'a.txt', content: 'neu' }))] });
    await send(env);
    const res = await resume(env, { callId: 'w1', approved: false });
    assert.ok(!fs.existsSync(env.f('a.txt')));
    assert.equal(ofType(res, 'workspace_changed').length, 0);
    assert.match(toolMessage(env, 'w1').content, /Rejected by the user/);
  });

  await check('direct: no tool_confirm, written + workspace_changed', async () => {
    const env = makeEnv({ agentMode: 'direct', rounds: [round(tc('w1', 'ws_write', { path: 'd/a.txt', content: 'x' }))] });
    fs.mkdirSync(env.f('d'));
    const res = await send(env);
    assert.equal(ofType(res, 'tool_confirm').length, 0);
    assert.equal(fs.readFileSync(env.f('d/a.txt'), 'utf8'), 'x');
    assert.deepEqual(ofType(res, 'workspace_changed').map((e) => e.paths), [['d/a.txt']]);
    assert.equal(ofType(res, 'done').length, 1);
  });

  await check('direct: todo_create still pauses', async () => {
    const env = makeEnv({ agentMode: 'direct', rounds: [round(tc('t1', 'todo_create', { title: 'x' }))] });
    const res = await send(env);
    const [confirm] = ofType(res, 'tool_confirm');
    assert.equal(confirm && confirm.id, 't1');
    assert.equal(confirm.preview, undefined);
    assert.deepEqual(env.otherExecuted, []);
  });

  await check('mode changed to direct between pause and resume: the turn keeps its start rule', async () => {
    const env = makeEnv({
      rounds: [
        round(tc('w1', 'ws_write', { path: 'a.txt', content: '1' })),
        round(tc('w2', 'ws_write', { path: 'b.txt', content: '2' })),
      ],
    });
    await send(env);
    env.wsDoc.agentMode = 'direct';
    const res = await resume(env, { callId: 'w1', approved: true });
    assert.equal(fs.readFileSync(env.f('a.txt'), 'utf8'), '1');
    const [confirm] = ofType(res, 'tool_confirm');
    assert.equal(confirm && confirm.id, 'w2', 'second write must still ask');
    assert.ok(!fs.existsSync(env.f('b.txt')));
  });

  await check('workspace archived between pause and resume -> error to the LLM, nothing written', async () => {
    const env = makeEnv({ rounds: [round(tc('w1', 'ws_write', { path: 'a.txt', content: 'x' }))] });
    await send(env);
    env.wsDoc.status = 'archived';
    const res = await resume(env, { callId: 'w1', approved: true });
    assert.ok(!fs.existsSync(env.f('a.txt')));
    const [result] = ofType(res, 'tool_result');
    assert.equal(result.success, false);
    assert.match(toolMessage(env, 'w1').content, /workspace is archived/);
    assert.equal(ofType(res, 'workspace_changed').length, 0);
  });

  await check('file changed between preview and resume -> conflict, not overwritten', async () => {
    const env = makeEnv({ rounds: [round(tc('w1', 'ws_write', { path: 'a.txt', content: 'agent' }))] });
    fs.writeFileSync(env.f('a.txt'), 'v1');
    await send(env);
    fs.writeFileSync(env.f('a.txt'), 'v2 by the user');
    await resume(env, { callId: 'w1', approved: true });
    assert.equal(fs.readFileSync(env.f('a.txt'), 'utf8'), 'v2 by the user');
    assert.match(toolMessage(env, 'w1').content, /conflict: file changed since the proposal/);
  });

  await check('unworkable ws_edit -> no tool_confirm, error to the LLM, turn goes on', async () => {
    const env = makeEnv({ rounds: [round(tc('e1', 'ws_edit', { path: 'a.txt', oldText: 'fehlt', newText: 'x' }))] });
    fs.writeFileSync(env.f('a.txt'), 'inhalt');
    const res = await send(env);
    assert.equal(ofType(res, 'tool_confirm').length, 0);
    assert.equal(env.llmCalls.length, 2, 'the LLM is asked again');
    assert.match(toolMessage(env, 'e1').content, /text not found/);
    assert.equal(ofType(res, 'done').length, 1);
  });

  await check('resume without an open proposal -> 404 proposal_expired', async () => {
    const env = makeEnv();
    await assert.rejects(resume(env, { callId: 'x', approved: true }), (err) => {
      assert.equal(err.getStatus(), 404);
      assert.deepEqual(err.getResponse(), { error: 'proposal_expired', message: 'Vorschlag verfallen — bitte erneut anfragen' });
      return true;
    });
  });

  await check('alwaysAllow exact "npm test": stored + run; next "npm test" without asking, "npm test -- -u" asks', async () => {
    const env = makeEnv({
      rounds: [
        round(tc('x1', 'ws_exec', { command: 'npm test' })),
        round(tc('x2', 'ws_exec', { command: 'npm test' }), tc('x3', 'ws_exec', { command: 'npm test -- -u' })),
      ],
    });
    env.fake.switches.execScript = { code: 0, stdout: 'ok' };
    const first = await send(env);
    const [c1] = ofType(first, 'tool_confirm');
    assert.equal(c1.preview.kind, 'command');
    assert.deepEqual(c1.allowSuggestions, [{ kind: 'command', match: 'exact', value: 'npm test' }]);
    const res = await resume(env, { callId: 'x1', approved: true, alwaysAllow: { kind: 'command', match: 'exact', value: 'npm test' } });
    assert.equal(env.allowAdds.length, 1);
    assert.deepEqual({ ...env.allowAdds[0], createdAt: undefined }, { kind: 'command', match: 'exact', value: 'npm test', createdAt: undefined });
    assert.deepEqual(env.fake.calls.agentCommands, ['npm test', 'npm test']);
    assert.deepEqual(ofType(res, 'tool_confirm').map((e) => e.id), ['x3']);
    assert.deepEqual(ofType(res, 'workspace_changed').map((e) => e.paths), [['.'], ['.']]);
  });

  await check('alwaysAllow files.write: stored, later ws_write in the same turn runs without asking', async () => {
    const env = makeEnv({
      rounds: [
        round(tc('w1', 'ws_write', { path: 'a.txt', content: '1' })),
        round(tc('w2', 'ws_edit', { path: 'a.txt', oldText: '1', newText: '2' })),
      ],
    });
    await send(env);
    const res = await resume(env, { callId: 'w1', approved: true, alwaysAllow: { kind: 'files.write' } });
    assert.equal(ofType(res, 'tool_confirm').length, 0);
    assert.equal(fs.readFileSync(env.f('a.txt'), 'utf8'), '2');
  });

  await check('alwaysAllow match prefix -> 400, nothing stored or run, proposal still open', async () => {
    const env = makeEnv({ rounds: [round(tc('x1', 'ws_exec', { command: 'npm test' }))] });
    env.fake.switches.execScript = { code: 0 };
    await send(env);
    await assert.rejects(
      resume(env, { callId: 'x1', approved: true, alwaysAllow: { kind: 'command', match: 'prefix', value: 'npm' } }),
      (err) => err.getStatus() === 400,
    );
    assert.equal(env.allowAdds.length, 0);
    assert.deepEqual(env.fake.calls.agentCommands, []);
    const res = await resume(env, { callId: 'x1', approved: false });
    assert.equal(ofType(res, 'done').length, 1, 'the proposal must still be resumable');
  });

  await check('alwaysAllow that does not cover the call -> 400, nothing stored or run', async () => {
    const env = makeEnv({ rounds: [round(tc('x1', 'ws_exec', { command: 'npm test' }))] });
    env.fake.switches.execScript = { code: 0 };
    await send(env);
    for (const alwaysAllow of [
      { kind: 'command', match: 'exact', value: 'npm run lint' },
      { kind: 'files.write' },
    ]) {
      await assert.rejects(resume(env, { callId: 'x1', approved: true, alwaysAllow }), (err) => err.getStatus() === 400);
    }
    await assert.rejects(
      resume(env, { callId: 'x1', approved: false, alwaysAllow: { kind: 'command', match: 'exact', value: 'npm test' } }),
      (err) => err.getStatus() === 400,
    );
    assert.equal(env.allowAdds.length, 0);
    assert.deepEqual(env.fake.calls.agentCommands, []);
  });

  await check('alwaysAllow for a non-ws_* write tool -> 400', async () => {
    const env = makeEnv({ rounds: [round(tc('t1', 'todo_create', { title: 'x' }))] });
    await send(env);
    await assert.rejects(
      resume(env, { callId: 't1', approved: true, alwaysAllow: { kind: 'files.write' } }),
      (err) => err.getStatus() === 400,
    );
    assert.deepEqual(env.otherExecuted, []);
  });

  await check('a stored allow entry is read per call (added during the turn -> applies)', async () => {
    const env = makeEnv({
      rounds: [
        round(tc('w1', 'ws_write', { path: 'a.txt', content: '1' })),
        round(tc('m1', 'ws_mkdir', { path: 'd' })),
      ],
    });
    await send(env);
    env.wsDoc.agentAllow = [{ kind: 'files.structure', createdAt: new Date() }];
    const res = await resume(env, { callId: 'w1', approved: true });
    assert.equal(ofType(res, 'tool_confirm').length, 0);
    assert.ok(fs.statSync(env.f('d')).isDirectory());
  });

  await check('abort during ws_exec -> the signal reaches the backend', async () => {
    const env = makeEnv({ agentMode: 'direct', rounds: [round(tc('x1', 'ws_exec', { command: 'sleep 100' }))] });
    env.fake.switches.execScript = { stdout: 'partial', delayMs: 5000 };
    const res = fakeRes();
    const started = Date.now();
    const p = send(env, 'go', fakeReq(), res);
    await new Promise((r) => setTimeout(r, 100));
    // The client is gone: Node closes the response, not the (long consumed) request.
    res.destroyed = true;
    res.emit('close');
    await p;
    assert.equal(env.fake.calls.aborts, 1);
    assert.ok(Date.now() - started < 3000, 'the exec must end on abort');
  });

  await check('persisted history: ws_write content cut to 4 KiB, live conversation keeps it whole', async () => {
    const big = 'x'.repeat(10000);
    const env = makeEnv({ agentMode: 'direct', rounds: [round(tc('w1', 'ws_write', { path: 'a.txt', content: big }))] });
    await send(env);
    assert.equal(fs.readFileSync(env.f('a.txt'), 'utf8'), big);
    const assistant = env.appended.find((m) => m.role === 'assistant');
    const rec = assistant.toolCalls.find((t) => t.id === 'w1');
    const args = JSON.parse(rec.arguments);
    assert.ok(Buffer.byteLength(args.content) <= 4096 + 32, String(args.content.length));
    assert.ok(args.content.startsWith('xxxx'));
    assert.equal(args.path, 'a.txt');
    const live = env.llmCalls[1].conversation.find((m) => m.role === 'assistant' && m.tool_calls);
    assert.equal(JSON.parse(live.tool_calls[0].function.arguments).content, big);
  });

  await check('other user cannot resume -> 404 proposal_expired', async () => {
    const env = makeEnv({ rounds: [round(tc('w1', 'ws_write', { path: 'a.txt', content: 'x' }))] });
    await send(env);
    await assert.rejects(
      resume(env, { callId: 'w1', approved: true }, fakeReq({ ...ADMIN, userId: oid().toString() })),
      (err) => err.getStatus() === 404 && err.getResponse().error === 'proposal_expired',
    );
    assert.ok(!fs.existsSync(env.f('a.txt')));
  });

  const silentEnd = [{ type: 'finish', reason: 'stop' }];

  await check('ws_exec with 3 MiB output: result within the budget, valid JSON, last line kept, no generic cut', async () => {
    const env = makeEnv({ agentMode: 'direct', rounds: [round(tc('x1', 'ws_exec', { command: 'npm run build' }))] });
    const body = Array.from({ length: 150000 }, (_, i) => `compiling file ${i}.ts`).join('\n');
    assert.ok(body.length > 3 * 1024 * 1024 - 1, String(body.length));
    env.fake.switches.execScript = { code: 2, stdout: `${body}\nFINAL: 3 errors found\n`, stderr: '' };
    const res = await send(env);
    const [result] = ofType(res, 'tool_result').filter((e) => e.id === 'x1');
    const { MAX_TOOL_RESULT_CHARS } = loadCompiled('chat/tool-result-limit.js');
    const llmSees = toolMessage(env, 'x1').content;
    assert.ok(llmSees.length <= MAX_TOOL_RESULT_CHARS, String(llmSees.length));
    assert.ok(!llmSees.includes('…[truncated]'));
    const parsed = JSON.parse(llmSees);
    assert.equal(parsed.exitCode, 2);
    assert.ok(parsed.stdout.endsWith('FINAL: 3 errors found\n'), parsed.stdout.slice(-80));
    assert.ok(!result.result.includes('…[truncated]'));
    assert.ok(JSON.parse(result.result).stdout.endsWith('FINAL: 3 errors found\n'));
  });

  await check('ws_* tool_result carries the stored result live (exec output + exit code)', async () => {
    const env = makeEnv({ agentMode: 'direct', rounds: [round(tc('x1', 'ws_exec', { command: 'npm test' }))] });
    env.fake.switches.execScript = { code: 3, stdout: 'hello out', stderr: 'bad' };
    const res = await send(env);
    const [result] = ofType(res, 'tool_result').filter((e) => e.id === 'x1');
    assert.ok(result && typeof result.result === 'string', JSON.stringify(res.events));
    const parsed = JSON.parse(result.result);
    assert.equal(parsed.exitCode, 3);
    assert.equal(parsed.stdout, 'hello out');
    assert.equal(parsed.stderr, 'bad');
    const stored = env.appended.find((m) => m.role === 'assistant').toolCalls.find((t) => t.id === 'x1');
    assert.equal(result.result, stored.result);
  });

  await check('non-ws tool_result carries no result field (main chat unchanged)', async () => {
    const env = makeEnv({ agentMode: 'direct', rounds: [round(tc('l1', 'todo_list', {}))] });
    const res = await send(env);
    const [result] = ofType(res, 'tool_result').filter((e) => e.id === 'l1');
    assert.ok(result);
    assert.equal('result' in result, false);
  });

  await check('IDE turn with tool calls but no text is stored (send)', async () => {
    const env = makeEnv({ agentMode: 'direct', rounds: [round(tc('w1', 'ws_write', { path: 'a.txt', content: 'x' })), silentEnd] });
    await send(env);
    const assistant = env.appended.find((m) => m.role === 'assistant');
    assert.ok(assistant, JSON.stringify(env.appended));
    assert.equal(assistant.content, '');
    assert.deepEqual(assistant.toolCalls.map((t) => t.id), ['w1']);
  });

  await check('IDE turn with tool calls but no text is stored (resume)', async () => {
    const env = makeEnv({ rounds: [round(tc('w1', 'ws_write', { path: 'a.txt', content: 'x' })), silentEnd] });
    await send(env);
    assert.equal(env.appended.filter((m) => m.role === 'assistant').length, 0);
    await resume(env, { callId: 'w1', approved: true });
    const assistant = env.appended.find((m) => m.role === 'assistant');
    assert.ok(assistant, JSON.stringify(env.appended));
    assert.equal(assistant.content, '');
    assert.deepEqual(assistant.toolCalls.map((t) => t.id), ['w1']);
  });

  // Task 5b: per-workspace tool sets (spec "Werkzeugumfang des IDE-Agenten").
  const TODO_TOOLS = ['todo_list', 'todo_get', 'todo_create', 'todo_comment'];
  const KNOWLEDGE_TOOLS = ['rag_search', 'knowledge_search', 'knowledge_get', 'knowledge_save'];
  const WIDE_ALLOWLIST = [
    ...WORKSPACE_AGENT_TOOLS, ...TODO_TOOLS, ...KNOWLEDGE_TOOLS,
    'todo_update', 'milestone_list', 'web_search', 'knowledge_update', 'snippet_search',
  ];
  const offered = (env) => [...env.llmCalls[0].tools].sort();

  await check('tool sets []: an IDE turn offers only ws_*', async () => {
    const env = makeEnv({ allowlist: WIDE_ALLOWLIST, agentToolSets: [] });
    await send(env);
    assert.deepEqual(offered(env), [...WORKSPACE_AGENT_TOOLS].sort());
  });

  await check("tool sets ['todos']: ws_* + the four todo tools, nothing else", async () => {
    const env = makeEnv({ allowlist: WIDE_ALLOWLIST, agentToolSets: ['todos'] });
    await send(env);
    assert.deepEqual(offered(env), [...WORKSPACE_AGENT_TOOLS, ...TODO_TOOLS].sort());
  });

  await check('legacy workspace without agentToolSets: ws_* + todos + knowledge', async () => {
    const env = makeEnv({ allowlist: WIDE_ALLOWLIST });
    await send(env);
    assert.deepEqual(offered(env), [...WORKSPACE_AGENT_TOOLS, ...TODO_TOOLS, ...KNOWLEDGE_TOOLS].sort());
  });

  await check('tool sets stay inside the global allowlist (no set tool is added)', async () => {
    const env = makeEnv({ allowlist: [...WORKSPACE_AGENT_TOOLS, 'todo_list'], agentToolSets: ['todos', 'knowledge'] });
    await send(env);
    assert.deepEqual(offered(env), [...WORKSPACE_AGENT_TOOLS, 'todo_list'].sort());
  });

  await check('a tool outside the sets is refused at execution, without asking', async () => {
    const env = makeEnv({
      allowlist: WIDE_ALLOWLIST,
      agentToolSets: ['todos'],
      rounds: [round(tc('m1', 'milestone_list', {}), tc('k1', 'knowledge_save', { title: 't', content: 'c' }))],
    });
    const res = await send(env);
    assert.equal(ofType(res, 'tool_confirm').length, 0);
    assert.deepEqual(env.otherExecuted, []);
    assert.match(toolMessage(env, 'm1').content, /not in the allowlist/);
    assert.match(toolMessage(env, 'k1').content, /not in the allowlist/);
  });

  await check('direct mode: knowledge_save (in the set) still pauses for confirmation', async () => {
    const env = makeEnv({
      agentMode: 'direct',
      allowlist: WIDE_ALLOWLIST,
      agentToolSets: ['knowledge'],
      rounds: [round(tc('k1', 'knowledge_save', { title: 't', content: 'c' }))],
    });
    const res = await send(env);
    const confirm = ofType(res, 'tool_confirm');
    assert.equal(confirm.length, 1);
    assert.equal(confirm[0].name, 'knowledge_save');
    assert.deepEqual(env.otherExecuted, []);
    await resume(env, { callId: 'k1', approved: true });
    assert.deepEqual(env.otherExecuted, ['knowledge_save']);
  });

  await check('direct mode: todo_comment (in the set) still pauses for confirmation', async () => {
    const env = makeEnv({
      agentMode: 'direct',
      allowlist: WIDE_ALLOWLIST,
      agentToolSets: ['todos'],
      rounds: [round(tc('c1', 'todo_comment', { todoId: 'x', content: 'c' }))],
    });
    const res = await send(env);
    assert.equal(ofType(res, 'tool_confirm').length, 1);
    assert.deepEqual(env.otherExecuted, []);
  });

  await check('non-IDE session ignores tool sets (main chat unchanged)', async () => {
    const env = makeEnv({ ide: false, allowlist: WIDE_ALLOWLIST, agentToolSets: [] });
    await send(env);
    assert.ok(offered(env).includes('milestone_list'));
    assert.ok(offered(env).includes('knowledge_save'));
  });

  await check('non-IDE turn with tool calls but no text stays unstored (unchanged)', async () => {
    const env = makeEnv({ ide: false, rounds: [round(tc('l1', 'todo_list', {})), silentEnd] });
    await send(env);
    assert.equal(env.appended.filter((m) => m.role === 'assistant').length, 0);
  });
  // Stop (client disconnect) over a real HTTP connection. A fake `req`
  // EventEmitter hid the bug: for a POST, Node emits the request's 'close' as
  // soon as the body parser has read the body — before the handler runs.
  await check('stop: client disconnects after ws_read -> the ws_edit the model sends afterwards is not executed', async () => {
    const env = makeEnv({
      agentMode: 'direct',
      rounds: [round(tc('r1', 'ws_read', { path: 'greet.js' })), delayed(300, round(tc('e1', 'ws_edit', EDIT)))],
    });
    fs.writeFileSync(env.f('greet.js'), GREET);
    const events = await overHttp(
      (req, res) => env.c.sendMessage(String(env.session._id), { content: 'go' }, req, res),
      { content: 'go' },
      { abortWhen: (ev) => ev.type === 'tool_result' && ev.id === 'r1' },
    );
    assert.ok(events.some((e) => e.type === 'tool_result' && e.id === 'r1'), JSON.stringify(events));
    assert.equal(fs.readFileSync(env.f('greet.js'), 'utf8'), GREET, 'ws_edit must not run after Stop');
    assert.ok(!storedCalls(env).includes('e1'), JSON.stringify(storedCalls(env)));
    assert.equal(env.llmCalls[1].signal.aborted, true, 'the disconnect must reach the LLM stream');
  });

  await check('stop: client disconnects during the first of two queued calls -> the queued ws_edit is not executed', async () => {
    const env = makeEnv({
      agentMode: 'direct',
      rounds: [round(tc('x1', 'ws_exec', { command: 'sleep 100' }), tc('e1', 'ws_edit', EDIT))],
    });
    fs.writeFileSync(env.f('greet.js'), GREET);
    env.fake.switches.execScript = { stdout: 'partial', delayMs: 1500 };
    await overHttp(
      (req, res) => env.c.sendMessage(String(env.session._id), { content: 'go' }, req, res),
      { content: 'go' },
      { abortWhen: (ev) => ev.type === 'tool_call' && ev.id === 'x1' },
    );
    assert.equal(fs.readFileSync(env.f('greet.js'), 'utf8'), GREET, 'queued ws_edit must not run after Stop');
    assert.ok(!storedCalls(env).includes('e1'), JSON.stringify(storedCalls(env)));
    assert.equal(env.fake.calls.aborts, 1, 'the running ws_exec must be aborted');
  });

  await check('stop: client gone before the stream starts (during context build) -> no tool runs', async () => {
    const env = makeEnv({ agentMode: 'direct', contextDelayMs: 400, rounds: [round(tc('e1', 'ws_edit', EDIT))] });
    fs.writeFileSync(env.f('greet.js'), GREET);
    await overHttp(
      (req, res) => env.c.sendMessage(String(env.session._id), { content: 'go' }, req, res),
      { content: 'go' },
      { abortAfterMs: 100 },
    );
    assert.equal(fs.readFileSync(env.f('greet.js'), 'utf8'), GREET);
    assert.ok(!storedCalls(env).includes('e1'), JSON.stringify(storedCalls(env)));
  });

  await check('stop on resume: client disconnects after the approved call -> the next ws_edit is not executed', async () => {
    const env = makeEnv({
      agentMode: 'direct',
      allowlist: WIDE_ALLOWLIST,
      agentToolSets: ['knowledge'],
      rounds: [round(tc('k1', 'knowledge_save', { title: 't', content: 'c' })), delayed(300, round(tc('e1', 'ws_edit', EDIT)))],
    });
    fs.writeFileSync(env.f('greet.js'), GREET);
    const first = await send(env);
    assert.equal(ofType(first, 'tool_confirm').length, 1);
    const body = { callId: 'k1', approved: true };
    await overHttp(
      (req, res) => env.c.resumeTool(String(env.session._id), body, req, res),
      body,
      { abortWhen: (ev) => ev.type === 'tool_result' && ev.id === 'k1' },
    );
    assert.deepEqual(env.otherExecuted, ['knowledge_save']);
    assert.equal(fs.readFileSync(env.f('greet.js'), 'utf8'), GREET, 'ws_edit must not run after Stop');
    assert.ok(!storedCalls(env).includes('e1'), JSON.stringify(storedCalls(env)));
  });

  // ---- final review round -------------------------------------------------------

  await check('M9: actor without content-write gets no ws_* in an IDE turn', async () => {
    const env = makeEnv({ rounds: [[{ type: 'content', delta: 'hi' }, { type: 'finish', reason: 'stop' }]] });
    const readOnly = { ...ADMIN, permissions: ['project:read', 'todo:read'], permissionsRestricted: true };
    await send(env, 'go', fakeReq(readOnly));
    const offered = env.llmCalls[0].tools;
    assert.ok(!offered.some((n) => n.startsWith('ws_')), offered.join(','));
    assert.ok(offered.includes('todo_list'), offered.join(','));
    // A writer still gets them.
    const env2 = makeEnv({ rounds: [[{ type: 'content', delta: 'hi' }, { type: 'finish', reason: 'stop' }]] });
    const writer = { ...ADMIN, permissions: ['project:read', 'project:write'], permissionsRestricted: true };
    await send(env2, 'go', fakeReq(writer));
    for (const t of WORKSPACE_AGENT_TOOLS) assert.ok(env2.llmCalls[0].tools.includes(t), t);
  });

  await check('M2: a new message drops the open proposal; resuming it -> proposal_expired', async () => {
    const env = makeEnv({
      rounds: [round(tc('w1', 'ws_write', { path: 'a.txt', content: 'neu' })), [{ type: 'content', delta: 'ok' }, { type: 'finish', reason: 'stop' }]],
    });
    const first = await send(env);
    assert.equal(ofType(first, 'tool_confirm').length, 1);
    assert.ok(env.c.pendingConfirmations.has(String(env.session._id)));
    // The pause holds no turn lock (T-561): the new message is accepted.
    assert.equal(env.redis.holder(turnLockKey(String(env.session._id))), null);
    await send(env, 'etwas anderes');
    assert.ok(!env.c.pendingConfirmations.has(String(env.session._id)));
    await assert.rejects(() => resume(env, { callId: 'w1', approved: true }), (err) => {
      assert.equal(err.getStatus(), 404);
      assert.equal(err.getResponse().error, 'proposal_expired');
      return true;
    });
    assert.ok(!fs.existsSync(env.f('a.txt')));
  });

  await check('T-561: IDE send while a turn runs -> 409 turn_in_progress, nothing stored; free afterwards', async () => {
    const env = makeEnv({ contextDelayMs: 100 });
    const first = send(env, 'eins');
    await sleep(20);
    await assert.rejects(() => send(env, 'zwei'), (err) => {
      assert.equal(err.getStatus(), 409);
      assert.equal(err.getResponse().error, 'turn_in_progress');
      return true;
    });
    await first;
    assert.deepEqual(env.appended.filter((m) => m.role === 'user').map((m) => m.content), ['eins']);
    assert.equal(env.redis.holder(turnLockKey(String(env.session._id))), null);
  });

  await check('T-561: lock released after a resumed turn and after Stop over HTTP', async () => {
    const env = makeEnv({ rounds: [round(tc('w1', 'ws_write', { path: 'a.txt', content: 'neu' }))] });
    await send(env);
    await resume(env, { callId: 'w1', approved: true });
    assert.equal(env.redis.holder(turnLockKey(String(env.session._id))), null);
    const env2 = makeEnv({
      agentMode: 'direct',
      rounds: [round(tc('r1', 'ws_read', { path: 'greet.js' })), delayed(300, round(tc('e1', 'ws_edit', EDIT)))],
    });
    fs.writeFileSync(env2.f('greet.js'), GREET);
    await overHttp(
      (req, res) => env2.c.sendMessage(String(env2.session._id), { content: 'go' }, req, res),
      { content: 'go' },
      { abortWhen: (ev) => ev.type === 'tool_result' && ev.id === 'r1' },
    );
    // overHttp may return before the handler's finally ran.
    for (let i = 0; i < 100 && env2.redis.holder(turnLockKey(String(env2.session._id))); i += 1) await sleep(10);
    assert.equal(env2.redis.holder(turnLockKey(String(env2.session._id))), null);
  });

  await check('M2: Stop while the preview is built -> no proposal stored, no tool_confirm', async () => {
    const env = makeEnv({ rounds: [round(tc('w1', 'ws_write', { path: 'a.txt', content: 'neu' }))] });
    const realPreview = env.c.tools.previewAgentTool.bind(env.c.tools);
    env.c.tools.previewAgentTool = async (...a) => { await sleep(300); return realPreview(...a); };
    const events = await overHttp(
      (req, res) => env.c.sendMessage(String(env.session._id), { content: 'go' }, req, res),
      { content: 'go' },
      { abortAfterMs: 100 },
    );
    assert.equal(events.filter((e) => e.type === 'tool_confirm').length, 0);
    assert.ok(!env.c.pendingConfirmations.has(String(env.session._id)));
    assert.ok(!fs.existsSync(env.f('a.txt')));
  });

  await check('M3: unparsable ws_write arguments are stored cut to 4 KiB', async () => {
    const big = '{"path":"a.txt","content":"' + 'x'.repeat(20000);
    const env = makeEnv({
      agentMode: 'direct',
      rounds: [[{ type: 'tool_call', id: 'b1', name: 'ws_write', arguments: big }, { type: 'finish', reason: 'tool_calls' }]],
    });
    await send(env);
    const stored = env.appended.filter((m) => m.role === 'assistant').flatMap((m) => m.toolCalls ?? []).find((t) => t.id === 'b1');
    assert.ok(stored, JSON.stringify(env.appended));
    assert.equal(stored.success, false);
    assert.ok(Buffer.byteLength(stored.arguments, 'utf8') < 4 * 1024 + 64, String(stored.arguments.length));
    assert.match(stored.arguments, /…\[truncated \d+ bytes\]$/);
  });

  await check('T-562: provider error after streamed text -> error event, partial text (and tools) stored', async () => {
    const failing = async function* () {
      yield { type: 'content', delta: 'Die halbe ' };
      yield { type: 'content', delta: 'Antwort' };
      throw new Error('Anthropic stream error (overloaded_error): Overloaded');
    };
    const env = makeEnv({ agentMode: 'direct', rounds: [round(tc('r1', 'ws_tree', {})), failing] });
    const res = await send(env);
    const errors = ofType(res, 'error');
    assert.equal(errors.length, 1, JSON.stringify(res.events));
    assert.match(errors[0].message, /overloaded_error/);
    assert.equal(ofType(res, 'done').length, 0, 'no done after an error');
    assert.equal(ofType(res, 'token').map((e) => e.content).join(''), 'Die halbe Antwort');
    const stored = env.appended.filter((m) => m.role === 'assistant');
    assert.equal(stored.length, 1, 'the partial turn is stored');
    assert.equal(stored[0].content, 'Die halbe Antwort\n\n[Antwort abgebrochen: Anthropic stream error (overloaded_error): Overloaded]',
      'marked as cut off for reload and replay');
    assert.deepEqual(stored[0].toolCalls.map((t) => t.id), ['r1']);
  });

  await check('T-562: provider error before any output (non-IDE) -> error event, nothing stored', async () => {
    const failing = async function* () { yield* []; throw new Error('OpenAI-protocol stream error: Model unloaded'); };
    const env = makeEnv({ ide: false, rounds: [failing] });
    const res = await send(env);
    assert.equal(ofType(res, 'error').length, 1, JSON.stringify(res.events));
    assert.match(ofType(res, 'error')[0].message, /Model unloaded/);
    assert.equal(env.appended.filter((m) => m.role === 'assistant').length, 0, 'a resend retries the turn (T-559)');
  });

  await check('T-562: empty answer without error -> done, no error, nothing stored', async () => {
    const env = makeEnv({ ide: false, rounds: [[{ type: 'finish', reason: 'stop' }]] });
    const res = await send(env);
    assert.equal(ofType(res, 'error').length, 0, JSON.stringify(res.events));
    assert.equal(ofType(res, 'done').length, 1);
    assert.equal(env.appended.filter((m) => m.role === 'assistant').length, 0);
  });

  await check('T-562: IDE tools ran, then an error before any text -> tool-only turn stored with the bare marker', async () => {
    const failing = async function* () { yield* []; throw new Error('OpenAI-protocol stream error: Model unloaded'); };
    const env = makeEnv({ agentMode: 'direct', rounds: [round(tc('r1', 'ws_tree', {})), failing] });
    const res = await send(env);
    assert.equal(ofType(res, 'error').length, 1, JSON.stringify(res.events));
    const stored = env.appended.filter((m) => m.role === 'assistant');
    assert.equal(stored.length, 1);
    assert.equal(stored[0].content, '[Antwort abgebrochen: OpenAI-protocol stream error: Model unloaded]');
    assert.deepEqual(stored[0].toolCalls.map((t) => t.id), ['r1'], 'the replay builds its tool summary from these');
  });

  await check('T-562: a successful turn is stored without a cut-off marker', async () => {
    const env = makeEnv({ ide: false, rounds: [[{ type: 'content', delta: 'Ganz' }, { type: 'finish', reason: 'stop' }]] });
    await send(env);
    const stored = env.appended.filter((m) => m.role === 'assistant');
    assert.equal(stored.length, 1);
    assert.equal(stored[0].content, 'Ganz');
  });

  await check('I1: ws_read of a 50 KB file in the loop -> valid JSON, no generic cut marker', async () => {
    const env = makeEnv({ agentMode: 'direct', rounds: [round(tc('r1', 'ws_read', { path: 'big.txt' }))] });
    const lines = Array.from({ length: 2000 }, (_, i) => `line ${String(i + 1).padStart(5, '0')} ${'abcdefghij'.repeat(2)}`);
    fs.writeFileSync(env.f('big.txt'), lines.join('\n') + '\n');
    await send(env);
    const msg = toolMessage(env, 'r1');
    assert.ok(msg.content.length <= 8000, String(msg.content.length));
    assert.ok(!msg.content.includes('…[truncated]'));
    const parsed = JSON.parse(msg.content);
    assert.equal(parsed.truncated, true);
    assert.equal(parsed.totalLines, 2000);
    assert.match(parsed.hash, /^[0-9a-f]{64}$/);
    const stored = env.appended.flatMap((m) => m.toolCalls ?? []).find((t) => t.id === 'r1');
    assert.doesNotThrow(() => JSON.parse(stored.result));
  });
}

(async () => {
  try {
    await main();
  } finally {
    for (const r of tmpRoots) fs.rmSync(r, { recursive: true, force: true });
  }
  console.log(`\n${total - failures}/${total} passed`);
  if (failures) process.exit(1);
})();
