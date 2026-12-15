#!/usr/bin/env node
/*
 * T-533 Task 3: the chat controller takes the place of each message.
 * - dock sessions: place checked per message (403 outside the scope, nothing
 *   stored, no LLM call), context owner/RAG/attachments/tools bound to it
 * - dock sessions are read-only: no write tool offered, none executed, also
 *   through the browser path `tools/execute`
 * - a paused confirmation keeps the place it was created at
 * - GET/PUT sessions/:id and persist hide turns asked at places the actor may
 *   not see, in dock and legacy sessions; so does MCP chat_get
 * - uploads need a project place in dock sessions; attachments must belong
 *   to the place's project
 * - MCP chat_send / chat_get refuse dock sessions
 * - legacy project sessions and IDE agent sessions behave as before
 * - resending the question of a failed turn does not store it twice; worker
 *   retries reach the client as SSE `retry` (T-559)
 * - one turn per session (T-561): a concurrent send / persist / resume gets
 *   409 `turn_in_progress` and stores nothing; the lock is released after
 *   success, error, client abort and a confirmation pause
 *
 * Drives `ChatController` with fakes (LLM, context, chat service, attachments)
 * and the real `ChatToolsService.execute` routing (dispatch stubbed).
 * No database, no network. Loads from dist/; run `npm run build` first.
 */
const path = require('node:path');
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

const { ChatToolsService } = loadCompiled('chat/chat-tools.js');
const { ChatController } = loadCompiled('chat/chat.controller.js');
const { ChatTurnLocks, turnLockKey } = loadCompiled('chat/chat-turn-lock.js');
const { createFakeTurnLockRedis } = require('./fake-turn-lock-redis.cjs');
const { RequestContext } = loadCompiled('common/request-context.js');
const mcpTools = loadCompiled('mcp-tools.js');
const { CallToolRequestSchema, ListToolsRequestSchema } = loadCompiled(
  '../node_modules/@modelcontextprotocol/sdk/dist/cjs/types.js',
);
const mongoose = nm('mongoose');

let failures = 0, total = 0;
async function check(label, fn) {
  total += 1;
  try { await fn(); console.log(`ok  ${label}`); }
  catch (err) { failures += 1; console.error(`FAIL ${label}\n    ${err && err.stack ? err.stack : err}`); }
}
const oid = () => new mongoose.Types.ObjectId();
const USER_ID = oid().toString();
const A = oid().toString();
const B = oid().toString();
/** Exists, but outside the actor's scope. */
const C = oid().toString();
const NAMES = new Map([[A, 'Alpha'], [B, 'Beta'], [C, 'Gamma']]);
const ACTOR = { userId: USER_ID, username: 'u', role: 'admin', projectScopeMode: 'allowlist', allowedProjectIds: [A, B] };
const PLACEHOLDER = '[Inhalt aus einem Bereich ohne Zugriff]';
const DOCK_WRITE_ERROR = 'Write tools are not available in the chat dock';

/** Runs `fn` as the restricted actor (scope checks read RequestContext). */
const asActor = (fn) => RequestContext.run(ACTOR, undefined, fn);

function makeEnv(opts = {}) {
  const session = {
    _id: oid(), userId: new mongoose.Types.ObjectId(USER_ID), title: 'Chat 15.12.2026, 10:00', messages: [],
    ...(opts.legacy ? { projectId: new mongoose.Types.ObjectId(opts.legacy) } : {}),
    ...(opts.ide ? { projectId: new mongoose.Types.ObjectId(A), ideAgent: true, workspaceId: oid() } : {}),
  };
  // Like a mongoose document: toObject() gives the plain fields.
  Object.defineProperty(session, 'toObject', { enumerable: false, value: () => ({ ...session }) });
  const titles = [];
  const listMineCalls = [];
  const chatService = {
    findById: async () => session,
    appendMessage: async (id, m) => { session.messages.push({ ...m, timestamp: new Date() }); return session; },
    appendMessages: async (id, ms) => { for (const m of ms) session.messages.push({ ...m, timestamp: new Date() }); return session; },
    autoTitle: async (id, content) => { titles.push(content); },
    listMine: async (userId, o) => { listMineCalls.push({ userId, o }); return []; },
    listSessions: async () => { throw new Error('listSessions must not be used with mine=1'); },
    updateTitle: async (id, title) => { session.title = title; return session; },
  };

  const dispatched = [];
  const tools = Object.create(ChatToolsService.prototype);
  tools.logger = { warn() {}, debug() {}, log() {} };
  tools.dispatch = async (name, args, projectId) => {
    dispatched.push({ name, args, projectId });
    return { success: true, result: { ok: true } };
  };
  tools.auditWrite = async () => undefined;

  const rounds = [...(opts.rounds ?? [])];
  const llmCalls = [];
  const allowlist = opts.allowlist ?? ['knowledge_search', 'todo_list', 'todo_update', 'todo_create'];
  const llm = {
    isEnabled: async () => true,
    getOptions: async () => ({
      enabled: true, toolsEnabled: opts.toolsEnabled ?? true, topK: 3, historyLimit: 10, toolsMaxIterations: 5,
      temperature: 0.2, maxTokens: 100, toolsAllowlist: allowlist,
    }),
    async *streamChatWithTools(_conversation, toolDefs, options) {
      llmCalls.push({ tools: toolDefs.map((t) => t.function.name) });
      const round = rounds.shift() ?? [{ type: 'content', delta: 'fertig' }, { type: 'finish', reason: 'stop' }];
      for (const ev of round) {
        // Test-only markers: a failing turn, a worker retry notice (T-559).
        if (ev.throw) throw new Error(ev.throw);
        // Holds the turn open until the test releases it (T-561).
        if (ev.wait) { await ev.wait; continue; }
        if (ev.retry) { options.onRetry(ev.retry); continue; }
        yield ev;
      }
    },
    async *streamChat() {
      llmCalls.push({ tools: [] });
      yield 'fertig';
    },
  };

  const contextCalls = [];
  const context = {
    build: async (owner, content, history, o) => {
      contextCalls.push({ owner, content, place: o.place, attachments: o.attachments, history });
      return { systemPrompt: 'sys', messages: [{ role: 'user', content }], contextRefs: [], images: undefined };
    },
    placeLookup: () => ({
      projectName: async (id) => NAMES.get(id) ?? null,
      customerName: async () => null,
    }),
  };

  const attachmentDocs = new Map();
  const created = [];
  const attachments = {
    getText: async (id) => {
      const a = attachmentDocs.get(id);
      if (!a) throw new Error('not found');
      return { attachment: a, text: 'inhalt' };
    },
    create: async (meta, file) => {
      created.push(meta);
      return { _id: oid(), originalName: file.originalname, mimeType: file.mimetype, size: file.buffer.length };
    },
  };
  const minio = { isEnabled: () => true };
  const workspaces = { findById: async () => { throw new Error('no workspace'); } };
  const activity = { record: async () => undefined };
  const redis = createFakeTurnLockRedis();
  const locks = new ChatTurnLocks(async () => redis, { warn() {} });
  const c = new ChatController(chatService, llm, context, tools, attachments, minio, workspaces, activity, {}, locks);
  const addAttachment = (projectId) => {
    const id = oid().toString();
    attachmentDocs.set(id, {
      _id: id, projectId: new mongoose.Types.ObjectId(projectId), originalName: 'a.txt', mimeType: 'text/plain', size: 6,
    });
    return id;
  };
  return { c, session, titles, listMineCalls, dispatched, llmCalls, contextCalls, created, addAttachment, rounds, redis, locks };
}

function fakeReq(user = ACTOR) {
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

async function send(env, body, res = fakeRes()) {
  await asActor(() => env.c.sendMessage(String(env.session._id), { content: 'frage', ...body }, fakeReq(), res));
  return res;
}
async function resume(env, body) {
  const res = fakeRes();
  await asActor(() => env.c.resumeTool(String(env.session._id), body, fakeReq(), res));
  return res;
}
const execute = (env, body) => asActor(() => env.c.executeTool(String(env.session._id), body, fakeReq()));

async function rejectsStatus(fn, status) {
  let err;
  try { await fn(); } catch (e) { err = e; }
  assert.ok(err, `expected HTTP ${status}, nothing was thrown`);
  assert.equal(typeof err.getStatus === 'function' ? err.getStatus() : err, status, err && err.message);
  return err;
}
const userPlaces = (env) => env.session.messages
  .filter((m) => m.role === 'user')
  .map((m) => (m.place?.projectId ? String(m.place.projectId) : undefined));

async function main() {
  await check('interleaved places: A, B, A stored per message, context bound to each', async () => {
    const env = makeEnv();
    for (const p of [A, B, A]) {
      const res = await send(env, { place: { projectId: p, page: 'todos' } });
      assert.equal(ofType(res, 'done').length, 1, JSON.stringify(res.events));
    }
    assert.deepEqual(userPlaces(env), [A, B, A]);
    assert.deepEqual(env.contextCalls.map((cc) => cc.owner.projectId), [A, B, A]);
    assert.deepEqual(env.contextCalls.map((cc) => cc.place && cc.place.projectId), [A, B, A]);
    const first = env.session.messages.find((m) => m.role === 'user');
    assert.ok(first.place.projectId instanceof mongoose.Types.ObjectId, 'place ids are stored as ObjectIds');
    assert.equal(first.place.label, 'Alpha');
    assert.equal(first.place.page, 'todos');
  });

  await check('first user message titles the session, later ones do not', async () => {
    const env = makeEnv();
    await send(env, { content: 'Erste Frage', place: { projectId: A } });
    await send(env, { content: 'Zweite Frage', place: { projectId: A } });
    assert.deepEqual(env.titles, ['Erste Frage']);
  });

  await check('place outside the actor scope -> 403, nothing stored, LLM never called', async () => {
    const env = makeEnv();
    await rejectsStatus(() => send(env, { place: { projectId: C } }), 403);
    assert.equal(env.session.messages.length, 0);
    assert.equal(env.llmCalls.length, 0);
    assert.equal(env.contextCalls.length, 0);
  });

  await check('unknown project place -> 404; malformed place -> 400; nothing stored', async () => {
    const env = makeEnv();
    const unknown = oid().toString();
    await asActor(async () => {
      ACTOR.allowedProjectIds.push(unknown);
      try {
        await rejectsStatus(() => env.c.sendMessage(String(env.session._id), { content: 'x', place: { projectId: unknown } }, fakeReq(), fakeRes()), 404);
      } finally { ACTOR.allowedProjectIds.pop(); }
    });
    await rejectsStatus(() => send(env, { place: { projectId: 'nope' } }), 400);
    await rejectsStatus(() => send(env, { place: 'A' }), 400);
    assert.equal(env.session.messages.length, 0);
  });

  await check('dock turn: only read tools offered; a write call anyway -> tool error, nothing dispatched, no confirmation', async () => {
    const env = makeEnv({ rounds: [round(tc('w1', 'todo_update', { id: 'x', status: 'done' }))] });
    const res = await send(env, { place: { projectId: A } });
    const offered = env.llmCalls[0].tools;
    assert.ok(offered.includes('knowledge_search'), String(offered));
    assert.ok(offered.includes('todo_list'), String(offered));
    assert.ok(!offered.includes('todo_update'), String(offered));
    assert.ok(!offered.includes('todo_create'), String(offered));
    assert.equal(ofType(res, 'tool_confirm').length, 0);
    const result = ofType(res, 'tool_result').find((e) => e.id === 'w1');
    assert.equal(result.success, false);
    assert.match(result.summary, /not available in the chat dock/);
    assert.deepEqual(env.dispatched, []);
    assert.equal(ofType(res, 'done').length, 1);
  });

  await check('dock turn: read tool runs with the place project as ToolContext', async () => {
    const env = makeEnv({ rounds: [round(tc('r1', 'knowledge_search', { query: 'x', projectId: B }))] });
    await send(env, { place: { projectId: A } });
    assert.equal(env.dispatched.length, 1);
    assert.equal(env.dispatched[0].projectId, A, 'pinned to the place, not to the LLM argument');
  });

  await check('dock turn: role/briefing extension is cut back to read tools', async () => {
    const env = makeEnv();
    await send(env, { place: { projectId: A }, briefingMode: true });
    const offered = env.llmCalls[0].tools;
    assert.ok(!offered.includes('milestone_create_with_todos'), String(offered));
  });

  await check('no place in a dock session -> context without owner, answer arrives', async () => {
    const env = makeEnv();
    const res = await send(env, {});
    assert.deepEqual(env.contextCalls[0].owner, {});
    assert.deepEqual(env.contextCalls[0].place, {});
    assert.equal(ofType(res, 'done').length, 1);
    const user = env.session.messages.find((m) => m.role === 'user');
    assert.equal(user.place, undefined);
    assert.ok(env.session.messages.some((m) => m.role === 'assistant' && m.content === 'fertig'));
  });

  await check('tools/execute in a dock session: write tool refused before execution', async () => {
    const env = makeEnv();
    const out = await execute(env, { name: 'todo_create', arguments: { title: 't' }, place: { projectId: A } });
    assert.equal(out.success, false);
    assert.equal(out.error, DOCK_WRITE_ERROR);
    assert.deepEqual(env.dispatched, []);
  });

  await check('tools/execute in a dock session without place: read tool runs with a foreign in-scope project', async () => {
    const env = makeEnv();
    const out = await execute(env, { name: 'knowledge_search', arguments: { query: 'q', projectId: B } });
    assert.equal(out.success, true, out.error);
    assert.equal(env.dispatched[0].projectId, B);
  });

  await check('tools/execute in a dock session: project outside the scope -> error, nothing dispatched', async () => {
    const env = makeEnv();
    const out = await execute(env, { name: 'knowledge_search', arguments: { query: 'q', projectId: C } });
    assert.equal(out.success, false);
    assert.deepEqual(env.dispatched, []);
  });

  await check('tools/execute with a place: args.projectId pinned to the checked place', async () => {
    const env = makeEnv();
    const out = await execute(env, { name: 'knowledge_search', arguments: { query: 'q', projectId: B }, place: { projectId: A } });
    assert.equal(out.success, true, out.error);
    assert.equal(env.dispatched[0].projectId, A);
    await rejectsStatus(() => execute(env, { name: 'knowledge_search', arguments: {}, place: { projectId: C } }), 403);
  });

  await check('tools/execute in a legacy session without place: pinned to the session as before', async () => {
    const env = makeEnv({ legacy: A });
    const out = await execute(env, { name: 'todo_create', arguments: { title: 't', projectId: B } });
    assert.equal(out.success, true, out.error);
    assert.equal(env.dispatched[0].projectId, A);
  });

  await check('legacy session (A) with an open confirmation: resume with place B in the body runs with A', async () => {
    const env = makeEnv({ legacy: A, rounds: [round(tc('c1', 'todo_create', { title: 't' }))] });
    const res = await send(env, {});
    assert.equal(ofType(res, 'tool_confirm').length, 1, JSON.stringify(res.events));
    await resume(env, { callId: 'c1', approved: true, place: { projectId: B } });
    assert.equal(env.dispatched.length, 1);
    assert.equal(env.dispatched[0].name, 'todo_create');
    assert.equal(env.dispatched[0].projectId, A);
  });

  await check('legacy session asked at place B: the confirmation keeps B', async () => {
    const env = makeEnv({ legacy: A, rounds: [round(tc('c1', 'todo_create', { title: 't' }))] });
    await send(env, { place: { projectId: B } });
    await resume(env, { callId: 'c1', approved: true });
    assert.equal(env.dispatched[0].projectId, B);
    assert.deepEqual(userPlaces(env), [B]);
  });

  await check('legacy session without place: context owner = session, no place option, nothing stored', async () => {
    const env = makeEnv({ legacy: A });
    await send(env, {});
    assert.equal(env.contextCalls[0].owner.projectId, A);
    assert.equal(env.contextCalls[0].place, undefined);
    assert.deepEqual(userPlaces(env), [undefined]);
    // Legacy sessions keep their write tools.
    assert.ok(env.llmCalls[0].tools.includes('todo_create'));
  });

  await check('IDE agent session: a sent place is ignored, owner stays the session', async () => {
    const env = makeEnv({ ide: true });
    await send(env, { place: { projectId: B } });
    assert.equal(env.contextCalls[0].owner.projectId, A);
    assert.equal(env.contextCalls[0].place, undefined);
    assert.deepEqual(userPlaces(env), [undefined]);
  });

  await check('GET sessions/:id: turn at a place without access shown as one placeholder', async () => {
    const env = makeEnv();
    const pl = (id, label) => ({ projectId: new mongoose.Types.ObjectId(id), label });
    env.session.messages.push(
      { role: 'user', content: 'qa', place: pl(A, 'Alpha'), timestamp: new Date() },
      { role: 'assistant', content: 'aa', timestamp: new Date() },
      { role: 'user', content: 'geheim', place: pl(C, 'Gamma'), timestamp: new Date() },
      { role: 'assistant', content: 'geheime antwort', timestamp: new Date() },
      { role: 'assistant', content: 'noch mehr', timestamp: new Date() },
      { role: 'user', content: 'ohne ort', timestamp: new Date() },
    );
    const out = await asActor(() => env.c.getSession(String(env.session._id), fakeReq()));
    assert.deepEqual(out.messages.map((m) => m.content), ['qa', 'aa', PLACEHOLDER, 'ohne ort']);
    assert.equal(out.title, env.session.title, 'first turn visible: title kept');
    const hidden = out.messages[2];
    assert.equal(hidden.role, 'user');
    assert.equal(hidden.place, undefined, 'no label of the hidden place');
    assert.equal(JSON.stringify(out).includes('Gamma'), false);
    assert.equal(JSON.stringify(out).includes('geheim'), false);
  });

  await check('GET sessions/:id: hidden first turn -> neutral title instead of the auto title', async () => {
    const env = makeEnv();
    env.session.title = 'Geheime Frage aus Gamma';
    env.session.messages.push(
      { role: 'user', content: 'geheim', place: { projectId: new mongoose.Types.ObjectId(C), label: 'Gamma' }, timestamp: new Date() },
      { role: 'assistant', content: 'x', timestamp: new Date() },
      { role: 'user', content: 'offen', place: { projectId: new mongoose.Types.ObjectId(A), label: 'Alpha' }, timestamp: new Date() },
    );
    const out = await asActor(() => env.c.getSession(String(env.session._id), fakeReq()));
    assert.equal(out.title, 'Gespräch');
    assert.equal(JSON.stringify(out).includes('Geheime'), false);
  });

  await check('autoTitle only for dock sessions, never legacy ones', async () => {
    const env = makeEnv({ legacy: A });
    await send(env, { content: 'Erste Frage' });
    await asActor(() => env.c.persistMessage(String(env.session._id), { userContent: 'x' }, fakeReq()));
    assert.deepEqual(env.titles, []);
  });

  await check('GET sessions/:id: legacy session returned unchanged', async () => {
    const env = makeEnv({ legacy: A });
    env.session.messages.push({ role: 'user', content: 'x', timestamp: new Date() });
    const out = await asActor(() => env.c.getSession(String(env.session._id), fakeReq()));
    assert.equal(out, env.session);
  });

  /** A visible A turn followed by a hidden C turn (C is outside ACTOR's scope). */
  const pushHiddenTurn = (env) => env.session.messages.push(
    { role: 'user', content: 'qa', place: { projectId: new mongoose.Types.ObjectId(A), label: 'Alpha' }, timestamp: new Date() },
    { role: 'assistant', content: 'aa', timestamp: new Date() },
    { role: 'user', content: 'geheim', place: { projectId: new mongoose.Types.ObjectId(C), label: 'Gamma' }, timestamp: new Date() },
    { role: 'assistant', content: 'geheime antwort', timestamp: new Date() },
  );
  const assertNoLeak = (out) => {
    assert.deepEqual(out.messages.map((m) => m.content), ['qa', 'aa', PLACEHOLDER]);
    const json = JSON.stringify(out);
    assert.equal(json.includes('geheim'), false, json);
    assert.equal(json.includes('Gamma'), false, json);
  };

  for (const kind of ['dock', 'legacy']) {
    const mk = () => makeEnv(kind === 'legacy' ? { legacy: A } : {});
    await check(`PUT sessions/:id (${kind}): hidden turns not returned`, async () => {
      const env = mk();
      pushHiddenTurn(env);
      const out = await asActor(() => env.c.updateSession(String(env.session._id), { title: 'Neu' }, fakeReq()));
      assertNoLeak(out);
      assert.equal(out.title, 'Neu');
    });
    await check(`POST sessions/:id/persist (${kind}): hidden turns not returned`, async () => {
      const env = mk();
      pushHiddenTurn(env);
      const out = await asActor(() => env.c.persistMessage(String(env.session._id), {
        userContent: 'q2', assistantContent: 'a2', place: { projectId: A },
      }, fakeReq()));
      const json = JSON.stringify(out);
      assert.equal(json.includes('geheim'), false, json);
      assert.equal(json.includes('Gamma'), false, json);
      assert.deepEqual(out.messages.map((m) => m.content), ['qa', 'aa', PLACEHOLDER, 'q2', 'a2']);
    });
  }

  await check('GET sessions/:id: legacy session with a turn asked at a hidden place -> placeholder', async () => {
    const env = makeEnv({ legacy: A });
    pushHiddenTurn(env);
    const out = await asActor(() => env.c.getSession(String(env.session._id), fakeReq()));
    assertNoLeak(out);
  });

  await check('GET sessions/:id: IDE agent session returned unchanged', async () => {
    const env = makeEnv({ ide: true });
    env.session.messages.push({ role: 'user', content: 'x', timestamp: new Date() });
    const out = await asActor(() => env.c.getSession(String(env.session._id), fakeReq()));
    assert.equal(out, env.session);
  });

  await check('GET sessions?mine=1 -> listMine of the user', async () => {
    const env = makeEnv();
    await asActor(() => env.c.listSessions(fakeReq(), undefined, undefined, undefined, undefined, '20', undefined, '1'));
    assert.equal(env.listMineCalls.length, 1);
    assert.equal(env.listMineCalls[0].userId, USER_ID);
    assert.equal(env.listMineCalls[0].o.limit, 20);
  });

  const file = { buffer: Buffer.from('hallo'), originalname: 'a.txt', mimetype: 'text/plain' };
  await check('upload in a dock session: without place -> 400, with project place -> stored under it', async () => {
    const env = makeEnv();
    const upload = (body) => asActor(() => env.c.uploadAttachment(String(env.session._id), file, body, fakeReq()));
    await rejectsStatus(() => upload({}), 400);
    await rejectsStatus(() => upload({ place: JSON.stringify({}) }), 400);
    await rejectsStatus(() => upload({ place: '{kaputt' }), 400);
    await rejectsStatus(() => upload({ place: JSON.stringify({ projectId: C }) }), 403);
    assert.equal(env.created.length, 0);
    await upload({ place: JSON.stringify({ projectId: B }) });
    assert.equal(env.created.length, 1);
    assert.equal(env.created[0].projectId, B);
  });

  await check('upload in a legacy session without place -> session project as before', async () => {
    const env = makeEnv({ legacy: A });
    await asActor(() => env.c.uploadAttachment(String(env.session._id), file, {}, fakeReq()));
    assert.equal(env.created[0].projectId, A);
  });

  await check('send with an attachment of project A at place B -> 400, nothing stored', async () => {
    const env = makeEnv();
    const att = env.addAttachment(A);
    await rejectsStatus(() => send(env, { place: { projectId: B }, attachmentIds: [att] }), 400);
    await rejectsStatus(() => send(env, { attachmentIds: [att] }), 400);
    assert.equal(env.session.messages.length, 0);
    assert.equal(env.llmCalls.length, 0);
    const res = await send(env, { place: { projectId: A }, attachmentIds: [att] });
    assert.equal(ofType(res, 'done').length, 1);
    assert.equal(env.contextCalls[0].attachments.length, 1);
  });

  await check('prepare in a dock session: place owner, read-only tools, place checked', async () => {
    const env = makeEnv();
    const out = await asActor(() => env.c.prepareMessage(String(env.session._id), { content: 'q', place: { projectId: B } }, fakeReq()));
    assert.equal(out.projectId, B);
    assert.equal(env.contextCalls[0].place.projectId, B);
    assert.ok(!out.toolsAllowlist.includes('todo_create'), String(out.toolsAllowlist));
    assert.ok(out.toolsAllowlist.includes('knowledge_search'));
    assert.ok(!out.tools.some((t) => t.function.name === 'todo_update'));
    await rejectsStatus(() => asActor(() => env.c.prepareMessage(String(env.session._id), { content: 'q', place: { projectId: C } }, fakeReq())), 403);
  });

  await check('persist in a dock session: user message carries the place, attachments bound to it', async () => {
    const env = makeEnv();
    const att = env.addAttachment(A);
    await rejectsStatus(() => asActor(() => env.c.persistMessage(String(env.session._id), {
      userContent: 'q', attachmentIds: [att], place: { projectId: B },
    }, fakeReq())), 400);
    assert.equal(env.session.messages.length, 0);
    await asActor(() => env.c.persistMessage(String(env.session._id), {
      userContent: 'q', assistantContent: 'a', place: { projectId: A, page: 'knowledge' },
    }, fakeReq()));
    assert.deepEqual(userPlaces(env), [A]);
    assert.equal(env.session.messages[0].place.label, 'Alpha');
    assert.deepEqual(env.titles, ['q']);
    await rejectsStatus(() => asActor(() => env.c.persistMessage(String(env.session._id), {
      userContent: 'q', place: { projectId: C },
    }, fakeReq())), 403);
  });

  // ---------- MCP ----------
  function mcpServer(chatService) {
    let callHandler = null;
    const server = {
      setRequestHandler(schema, fn) { if (schema === CallToolRequestSchema) callHandler = fn; else if (schema !== ListToolsRequestSchema) { /* ignore */ } },
    };
    const noop = new Proxy({}, { get: (_t, prop) => (prop === 'then' ? undefined : () => Promise.resolve(undefined)) });
    const services = new Proxy({
      chatService,
      chatContextService: { build: async () => { throw new Error('context must not be built'); } },
      chatLlmService: { isEnabled: async () => true, getOptions: async () => ({}) },
      notificationsService: { create: () => Promise.resolve() },
    }, { get: (t, prop) => (prop in t ? t[prop] : noop) });
    mcpTools.registerMcpTools(server, services);
    return (name, args) => asActor(() => callHandler({ params: { name, arguments: args } }));
  }

  await check('resending the question of a failed turn stores it once (T-559)', async () => {
    const env = makeEnv({ rounds: [[{ throw: 'no response from model within 290 s' }]] });
    const failed = await send(env, { content: 'Wie geht das?', place: { projectId: A } });
    assert.equal(ofType(failed, 'error').length, 1, JSON.stringify(failed.events));
    const retried = await send(env, { content: 'Wie geht das?', place: { projectId: A } });
    assert.equal(ofType(retried, 'done').length, 1, JSON.stringify(retried.events));
    assert.deepEqual(env.session.messages.map((m) => [m.role, m.content]), [['user', 'Wie geht das?'], ['assistant', 'fertig']]);
    // The retried turn sees the question once, as the current message: not in its history.
    assert.deepEqual(env.contextCalls[1].history.map((m) => m.content), []);
  });

  await check('a different question, another place, or a repeat after an answer is stored again (T-559)', async () => {
    const env = makeEnv({ rounds: [[{ throw: 'down' }], [{ throw: 'down' }]] });
    await send(env, { content: 'q1', place: { projectId: A } });
    await send(env, { content: 'q2', place: { projectId: A } });
    await send(env, { content: 'q2', place: { projectId: B } });
    await send(env, { content: 'q2', place: { projectId: B } });
    assert.deepEqual(env.session.messages.map((m) => [m.role, m.content]), [
      ['user', 'q1'], ['user', 'q2'], ['user', 'q2'], ['assistant', 'fertig'], ['user', 'q2'], ['assistant', 'fertig'],
    ]);
  });

  await check('persist (browser mode) after a failed server turn stores the question once (T-559)', async () => {
    const env = makeEnv({ rounds: [[{ throw: 'down' }]] });
    await send(env, { content: 'Frage', place: { projectId: A } });
    await asActor(() => env.c.persistMessage(String(env.session._id), {
      userContent: 'Frage', assistantContent: 'Antwort', place: { projectId: A },
    }, fakeReq()));
    assert.deepEqual(env.session.messages.map((m) => [m.role, m.content]), [['user', 'Frage'], ['assistant', 'Antwort']]);
  });

  await check('a worker retry reaches the client as SSE retry (T-559)', async () => {
    const info = { attempt: 2, maxAttempts: 3, reason: 'first byte timeout', failover: false };
    const env = makeEnv({ rounds: [[{ retry: info }, { type: 'content', delta: 'ok' }, { type: 'finish', reason: 'stop' }]] });
    const res = await send(env, { place: { projectId: A } });
    assert.deepEqual(ofType(res, 'retry'), [{ type: 'retry', ...info }]);
    assert.equal(ofType(res, 'done').length, 1);
  });

  // ---- T-561: one turn per session ----
  const gate = () => {
    let open;
    const wait = new Promise((r) => { open = r; });
    return { wait, open };
  };
  const until = async (cond) => {
    for (let i = 0; i < 200 && !cond(); i += 1) await new Promise((r) => setImmediate(r));
    assert.ok(cond(), 'condition not reached');
  };
  const lockHolder = (env) => env.redis.holder(turnLockKey(String(env.session._id)));
  const userCount = (env) => env.session.messages.filter((m) => m.role === 'user').length;

  await check('two concurrent sends: second gets 409 turn_in_progress, question stored once (T-561)', async () => {
    const g = gate();
    const env = makeEnv({ rounds: [[{ wait: g.wait }, { type: 'content', delta: 'ok' }, { type: 'finish', reason: 'stop' }]] });
    const first = send(env, { content: 'Doppelt?', place: { projectId: A } });
    await until(() => env.llmCalls.length === 1);
    const err = await rejectsStatus(() => send(env, { content: 'Doppelt?', place: { projectId: A } }), 409);
    assert.equal(err.getResponse().error, 'turn_in_progress');
    assert.equal(userCount(env), 1);
    g.open();
    const res = await first;
    assert.equal(ofType(res, 'done').length, 1, JSON.stringify(res.events));
    assert.deepEqual(env.session.messages.map((m) => [m.role, m.content]), [['user', 'Doppelt?'], ['assistant', 'ok']]);
    assert.equal(env.llmCalls.length, 1);
    assert.equal(lockHolder(env), null, 'released after success');
  });

  await check('truly simultaneous sends (same tick): exactly one question stored (T-561)', async () => {
    const env = makeEnv();
    const results = await Promise.allSettled([
      send(env, { content: 'Gleichzeitig', place: { projectId: A } }),
      send(env, { content: 'Gleichzeitig', place: { projectId: A } }),
    ]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    const rejected = results.find((r) => r.status === 'rejected');
    assert.equal(rejected.reason.getStatus(), 409);
    assert.equal(userCount(env), 1);
  });

  await check('lock released after a failed turn (T-561)', async () => {
    const env = makeEnv({ rounds: [[{ throw: 'down' }]] });
    const res = await send(env, { place: { projectId: A } });
    assert.equal(ofType(res, 'error').length, 1);
    assert.equal(lockHolder(env), null);
    await send(env, { place: { projectId: A } });
  });

  await check('lock released when the client aborts (T-561)', async () => {
    const g = gate();
    const env = makeEnv({ rounds: [[{ wait: g.wait }, { type: 'content', delta: 'zu spät' }, { type: 'finish', reason: 'stop' }]] });
    const res = fakeRes();
    const turn = send(env, { place: { projectId: A } }, res);
    await until(() => env.llmCalls.length === 1);
    assert.ok(lockHolder(env), 'held while the turn runs');
    res.destroyed = true;
    res.emit('close');
    g.open();
    await turn;
    assert.equal(lockHolder(env), null);
    await send(env, { content: 'nächste', place: { projectId: A } });
  });

  await check('a paused confirmation does not hold the lock; a new message still discards it (T-561)', async () => {
    const env = makeEnv({ legacy: A, rounds: [round(tc('c1', 'todo_create', { title: 't' }))] });
    const res = await send(env, {});
    assert.equal(ofType(res, 'tool_confirm').length, 1, JSON.stringify(res.events));
    assert.equal(lockHolder(env), null);
    await send(env, { content: 'lieber anders' });
    await rejectsStatus(() => resume(env, { callId: 'c1', approved: true }), 404);
    assert.equal(env.dispatched.length, 0);
  });

  await check('send / resume / persist while a turn runs -> 409, nothing stored, proposal kept (T-561)', async () => {
    const env = makeEnv({ legacy: A, rounds: [round(tc('c1', 'todo_create', { title: 't' }))] });
    await send(env, {});
    const before = env.session.messages.length;
    const held = await env.locks.acquire(String(env.session._id));
    await rejectsStatus(() => send(env, { content: 'neu' }), 409);
    await rejectsStatus(() => resume(env, { callId: 'c1', approved: true }), 409);
    await rejectsStatus(() => asActor(() => env.c.persistMessage(String(env.session._id), {
      userContent: 'neu', assistantContent: 'Antwort',
    }, fakeReq())), 409);
    assert.equal(env.session.messages.length, before);
    await held.release();
    // The proposal survived the refused send and resume.
    await resume(env, { callId: 'c1', approved: true });
    assert.equal(env.dispatched.length, 1);
    assert.equal(lockHolder(env), null);
  });

  await check('MCP chat_send / chat_get refuse dock sessions', async () => {
    const env = makeEnv();
    const invoke = mcpServer({ findById: async () => env.session, appendMessages: async () => { throw new Error('must not append'); } });
    for (const [name, args] of [['chat_send', { sessionId: String(env.session._id), content: 'x' }], ['chat_get', { id: String(env.session._id) }]]) {
      const res = await invoke(name, args);
      assert.equal(res.isError, true, `${name}: ${JSON.stringify(res)}`);
      assert.match(res.content[0].text, /Dock-Sitzungen sind nur in der Oberfläche nutzbar/);
    }
  });

  await check('MCP chat_get on a legacy session still works', async () => {
    const env = makeEnv({ legacy: A });
    const invoke = mcpServer({ findById: async () => env.session });
    const res = await invoke('chat_get', { id: String(env.session._id) });
    assert.ok(!res.isError, JSON.stringify(res));
  });

  await check('MCP chat_get on a legacy session: turns at hidden places come back as placeholders', async () => {
    const env = makeEnv({ legacy: A });
    pushHiddenTurn(env);
    const invoke = mcpServer({ findById: async () => env.session });
    const res = await invoke('chat_get', { id: String(env.session._id) });
    assert.ok(!res.isError, JSON.stringify(res));
    const text = res.content[0].text;
    assert.equal(text.includes('geheim'), false, text);
    assert.equal(text.includes('Gamma'), false, text);
    assert.ok(text.includes(PLACEHOLDER), text);
    assert.ok(text.includes('"qa"'), text);
  });
}

(async () => {
  await main();
  console.log(`\n${total - failures}/${total} passed`);
  if (failures) process.exit(1);
})();
