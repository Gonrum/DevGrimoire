#!/usr/bin/env node
/*
 * Workspace agent chat, data model (Task 1): agentMode, agent-allow list,
 * workspace-bound chat sessions. Loads from dist/ (run `npm run build` first).
 * No database: Mongo filters of the fakes are evaluated with `sift`.
 */
const path = require('node:path');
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
const sift = nm('sift').default || nm('sift');
const mongoose = nm('mongoose');
const { validate } = nm('class-validator');
const { plainToInstance } = nm('class-transformer');

const { WorkspacesService } = loadCompiled('workspaces/workspaces.service.js');
const { WorkspacesController } = loadCompiled('workspaces/workspaces.controller.js');
const { UpdateWorkspaceDto } = loadCompiled('workspaces/dto/update-workspace.dto.js');
const { CreateWorkspaceDto } = loadCompiled('workspaces/dto/create-workspace.dto.js');
const { agentToolSetsOf } = loadCompiled('workspaces/agent-tool-sets.js');
const { WorkspaceSchema } = loadCompiled('workspaces/schemas/workspace.schema.js');
const { ChatSessionSchema } = loadCompiled('chat/schemas/chat-session.schema.js');
const { CreateChatSessionDto } = loadCompiled('chat/dto/chat.dto.js');
const { ChatService } = loadCompiled('chat/chat.service.js');
const { RequestContext } = loadCompiled('common/request-context.js');

let failures = 0, total = 0;
async function check(label, fn) {
  total += 1;
  try { await fn(); console.log(`✓ ${label}`); }
  catch (err) { failures += 1; console.error(`✗ ${label}\n    ${err && err.stack ? err.stack : err}`); }
}
const statusOf = (e) => (typeof e.getStatus === 'function' ? e.getStatus() : e.status);
const rejectsWith = async (fn, status) => {
  let err;
  try { await fn(); } catch (e) { err = e; }
  assert.ok(err, 'expected a rejection');
  assert.equal(statusOf(err), status, `status ${statusOf(err)}: ${err.message}`);
};
const oid = () => new mongoose.Types.ObjectId();
const PROJECT = oid();
const OTHER_PROJECT = oid();

// ---- fakes -------------------------------------------------------------------

function makeWorkspace(over = {}) {
  const ws = {
    _id: oid(), projectId: PROJECT, name: 'w', location: 'container', agentMode: 'confirm', agentAllow: [], ...over,
    toJSON() { const rest = { ...this }; delete rest.toJSON; return rest; },
  };
  return ws;
}
function makeWsModel(docs) {
  const find = (id) => docs.find((d) => String(d._id) === String(id)) || null;
  return {
    findById: (id) => ({ exec: async () => find(id) }),
    findOneAndUpdate: (filter, update) => ({
      exec: async () => {
        const doc = docs.find((d) => sift(filter)(d));
        if (!doc) return null;
        if (update.$push) for (const [k, v] of Object.entries(update.$push)) doc[k].push({ _id: oid(), ...v });
        return doc;
      },
    }),
    updateOne: (filter, update) => ({
      exec: async () => {
        const doc = docs.find((d) => d.agentAllow.some((e) => String(e._id) === String(filter['agentAllow._id'])));
        if (!doc || String(doc._id) !== String(filter._id)) return { modifiedCount: 0 };
        doc.agentAllow = doc.agentAllow.filter((e) => String(e._id) !== String(update.$pull.agentAllow._id));
        return { modifiedCount: 1 };
      },
    }),
    findByIdAndUpdate: (id, upd) => ({ exec: async () => { const d = find(id); if (d) Object.assign(d, upd); return d; } }),
  };
}
const events = { emit() {} };
const wsService = (docs) => new WorkspacesService(makeWsModel(docs), events, {});

function makeChatModel() {
  const store = [];
  return {
    store,
    create: async (d) => { const s = { _id: oid(), title: 't', createdAt: new Date(), ...d }; store.push(s); return s; },
    projections: [],
    find(filter, projection) {
      this.projections.push(projection);
      const chain = { sort: () => chain, skip: () => chain, limit: () => chain, exec: async () => store.filter(sift(filter)) };
      return chain;
    },
    deleteMany: (filter) => ({
      exec: async () => {
        const hit = store.filter(sift(filter));
        for (const d of hit) store.splice(store.indexOf(d), 1);
        return { deletedCount: hit.length };
      },
    }),
  };
}
const chatService = (ws, model = makeChatModel()) => ({ model, svc: new ChatService(model, {}, events, ws) });
const USER = oid().toString();

(async () => {
  // ---- agent-allow
  const entryOf = (ws, kind) => ws.agentAllow.filter((e) => e.kind === kind);

  await check('add file-kind rules; duplicate is not stored twice', async () => {
    const ws = makeWorkspace();
    const svc = wsService([ws]);
    await svc.addAgentAllow(String(ws._id), { kind: 'files.write' });
    await svc.addAgentAllow(String(ws._id), { kind: 'files.write' });
    await svc.addAgentAllow(String(ws._id), { kind: 'files.delete' });
    assert.equal(entryOf(ws, 'files.write').length, 1);
    assert.equal(ws.agentAllow.length, 2);
    assert.ok(ws.agentAllow[0]._id && ws.agentAllow[0].createdAt instanceof Date);
  });
  await check('command rules: trimmed; the same exact value is a duplicate', async () => {
    const ws = makeWorkspace();
    const svc = wsService([ws]);
    await svc.addAgentAllow(String(ws._id), { kind: 'command', match: 'exact', value: '  npm test ' });
    await svc.addAgentAllow(String(ws._id), { kind: 'command', match: 'exact', value: 'npm test' });
    await svc.addAgentAllow(String(ws._id), { kind: 'command', match: 'exact', value: 'npm test -- -u' });
    assert.equal(ws.agentAllow.length, 2);
    assert.equal(ws.agentAllow[0].value, 'npm test');
  });
  await check('a stored prefix entry is no duplicate of the exact rule with the same value', async () => {
    const ws = makeWorkspace({ agentAllow: [{ _id: oid(), kind: 'command', match: 'prefix', value: 'npm test', createdAt: new Date() }] });
    const svc = wsService([ws]);
    await svc.addAgentAllow(String(ws._id), { kind: 'command', match: 'exact', value: 'npm test' });
    assert.deepEqual(ws.agentAllow.map((e) => e.match), ['prefix', 'exact']);
  });
  await check('101st distinct rule -> 400, a duplicate at the cap is still fine', async () => {
    const ws = makeWorkspace();
    const svc = wsService([ws]);
    for (let i = 0; i < 100; i += 1) await svc.addAgentAllow(String(ws._id), { kind: 'command', match: 'exact', value: `c${i}` });
    assert.equal(ws.agentAllow.length, 100);
    await rejectsWith(() => svc.addAgentAllow(String(ws._id), { kind: 'command', match: 'exact', value: 'c-new' }), 400);
    await svc.addAgentAllow(String(ws._id), { kind: 'command', match: 'exact', value: 'c5' });
    assert.equal(ws.agentAllow.length, 100);
  });
  await check('match prefix -> 400 "prefix rules are no longer supported" for any value; exact stores the same value', async () => {
    const ws = makeWorkspace();
    const svc = wsService([ws]);
    const id = String(ws._id);
    const values = ['git status', 'make', 'npm test', 'ls', 'bash -c', 'echo a;b', 'echo a\nb', "sed -n '1e id'"];
    for (const value of values) {
      await rejectsWith(() => svc.addAgentAllow(id, { kind: 'command', match: 'prefix', value }), 400);
      try { await svc.addAgentAllow(id, { kind: 'command', match: 'prefix', value }); } catch (e) {
        assert.match(e.message, /prefix rules are no longer supported; allow the exact command/);
      }
    }
    assert.equal(ws.agentAllow.length, 0);
    for (const value of values) await svc.addAgentAllow(id, { kind: 'command', match: 'exact', value });
    assert.equal(ws.agentAllow.length, values.length);
    assert.ok(ws.agentAllow.every((e) => e.match === 'exact'));
  });
  await check('values are edge-trimmed of spaces/tabs only (NBSP stays)', async () => {
    const ws = makeWorkspace();
    const svc = wsService([ws]);
    await svc.addAgentAllow(String(ws._id), { kind: 'command', match: 'exact', value: '\t npm test \u00a0' });
    assert.equal(ws.agentAllow[0].value, 'npm test \u00a0');
  });
  await check('invalid input -> 400 (kind, match, value empty/too long/non-string)', async () => {
    const ws = makeWorkspace();
    const svc = wsService([ws]);
    const id = String(ws._id);
    for (const bad of [
      { kind: 'nope' }, {}, { kind: 'command', match: 'glob', value: 'x' }, { kind: 'command', match: 'exact' },
      { kind: 'command', match: 'exact', value: '   ' }, { kind: 'command', match: 'exact', value: 'a'.repeat(501) },
      { kind: 'command', match: 'exact', value: 5 },
    ]) await rejectsWith(() => svc.addAgentAllow(id, bad), 400);
    await svc.addAgentAllow(id, { kind: 'command', match: 'exact', value: 'a'.repeat(500) });
    assert.equal(ws.agentAllow.length, 1);
  });
  await check('remove: deletes the entry; unknown / malformed entry id and unknown workspace -> 404', async () => {
    const ws = makeWorkspace();
    const svc = wsService([ws]);
    await svc.addAgentAllow(String(ws._id), { kind: 'files.structure' });
    const entryId = String(ws.agentAllow[0]._id);
    await rejectsWith(() => svc.removeAgentAllow(String(ws._id), String(oid())), 404);
    await rejectsWith(() => svc.removeAgentAllow(String(ws._id), 'not-an-id'), 404);
    await rejectsWith(() => svc.removeAgentAllow(String(oid()), entryId), 404);
    await svc.removeAgentAllow(String(ws._id), entryId);
    assert.equal(ws.agentAllow.length, 0);
    await rejectsWith(() => svc.removeAgentAllow(String(ws._id), entryId), 404);
  });
  await check('agent-allow respects project access of the actor (403)', async () => {
    const ws = makeWorkspace();
    const svc = wsService([ws]);
    const actor = { userId: 'u', username: 'u', role: 'user', projectScopeMode: 'selected', allowedProjectIds: [] };
    await rejectsWith(() => RequestContext.run(actor, undefined, () => svc.addAgentAllow(String(ws._id), { kind: 'files.write' })), 403);
    await rejectsWith(() => RequestContext.run(actor, undefined, () => svc.removeAgentAllow(String(ws._id), String(oid()))), 403);
  });

  // ---- agentMode
  await check('update DTO: agentMode direct/confirm valid, yolo invalid', async () => {
    for (const m of ['direct', 'confirm']) assert.equal((await validate(plainToInstance(UpdateWorkspaceDto, { agentMode: m }))).length, 0);
    assert.ok((await validate(plainToInstance(UpdateWorkspaceDto, { agentMode: 'yolo' }))).length >= 1);
  });
  await check('update with agentMode direct is stored', async () => {
    const ws = makeWorkspace();
    const svc = wsService([ws]);
    await svc.update(String(ws._id), { agentMode: 'direct' });
    assert.equal(ws.agentMode, 'direct');
  });
  await check('update with agentCredentials true is stored', async () => {
    const ws = makeWorkspace();
    const svc = wsService([ws]);
    await svc.update(String(ws._id), { agentCredentials: true });
    assert.equal(ws.agentCredentials, true);
  });
  await check('schema defaults: agentMode confirm, agentAllow []; chat ideAgent false', () => {
    assert.equal(WorkspaceSchema.path('agentMode').options.default, 'confirm');
    assert.equal(WorkspaceSchema.path('agentAllow').options.default.length, 0);
    assert.equal(ChatSessionSchema.path('ideAgent').options.default, false);
    assert.ok(ChatSessionSchema.indexes().some(([k]) => k.userId === 1 && k.workspaceId === 1 && k.updatedAt === -1));
  });
  await check('controller responses carry agentMode (legacy -> confirm) and agentAllow; add/remove routes', async () => {
    const legacy = { _id: oid(), projectId: PROJECT, name: 'l', location: 'container', toJSON() { return { _id: this._id, name: 'l' }; } };
    const ws = makeWorkspace({ agentMode: 'direct' });
    const svc = wsService([ws]);
    svc.findByProject = async () => [legacy, ws];
    const ctrl = new WorkspacesController(svc, {}, {}, {}, {}, {}, { findManyByIds: async () => [] });
    const list = await ctrl.findAll(PROJECT.toString());
    assert.equal(list[0].agentMode, 'confirm');
    assert.deepEqual(list[0].agentAllow, []);
    assert.equal(list[1].agentMode, 'direct');
    assert.equal(list[0].agentCredentials, false, 'legacy -> false');
    assert.equal(list[1].agentCredentials, false);
    assert.equal((await ctrl.update(String(ws._id), { agentCredentials: true })).agentCredentials, true);
    const out = await ctrl.addAgentAllow(String(ws._id), { kind: 'files.write' });
    assert.equal(out.agentAllow.length, 1);
    await ctrl.removeAgentAllow(String(ws._id), String(out.agentAllow[0]._id));
    assert.equal(ws.agentAllow.length, 0);
    assert.ok(!('inactive' in out.agentAllow[0]), 'active entries carry no flag');
    // Stored prefix entries (legacy): marked inactive in responses only, still deletable.
    const prefixId = oid();
    ws.agentAllow = [
      { _id: prefixId, kind: 'command', match: 'prefix', value: 'npm test', createdAt: new Date() },
      { _id: oid(), kind: 'command', match: 'exact', value: 'npm test', createdAt: new Date() },
      { _id: oid(), kind: 'files.write', createdAt: new Date() },
    ];
    const shown = (await ctrl.findOne(String(ws._id))).agentAllow;
    assert.deepEqual(shown.map((e) => e.inactive === true), [true, false, false]);
    assert.ok(!('inactive' in shown[1]) && !('inactive' in shown[2]));
    assert.equal(shown[0].value, 'npm test');
    assert.ok(ws.agentAllow.every((e) => !('inactive' in e)), 'computed, not stored');
    await ctrl.removeAgentAllow(String(ws._id), String(prefixId));
    assert.deepEqual(ws.agentAllow.map((e) => e.match), ['exact', undefined]);
    ws.agentAllow = [];
    assert.equal((await ctrl.update(String(ws._id), { agentMode: 'confirm' })).agentMode, 'confirm');
  });

  // ---- agentToolSets (Task 5b)
  await check('DTOs: agentToolSets accepts todos/knowledge/[]; rejects unknown entries and non-arrays', async () => {
    const base = { projectId: String(PROJECT), name: 'w' };
    for (const sets of [[], ['todos'], ['knowledge'], ['todos', 'knowledge']]) {
      assert.equal((await validate(plainToInstance(UpdateWorkspaceDto, { agentToolSets: sets }))).length, 0, JSON.stringify(sets));
      assert.equal((await validate(plainToInstance(CreateWorkspaceDto, { ...base, agentToolSets: sets }))).length, 0, JSON.stringify(sets));
    }
    for (const bad of [['web'], 'todos', [1], ['todos', 'ws_exec'], ['todos', 'todos', 'todos', 'todos', 'todos']]) {
      assert.ok((await validate(plainToInstance(UpdateWorkspaceDto, { agentToolSets: bad }))).length >= 1, JSON.stringify(bad));
      assert.ok((await validate(plainToInstance(CreateWorkspaceDto, { ...base, agentToolSets: bad }))).length >= 1, JSON.stringify(bad));
    }
  });
  await check('schema default and legacy reading: both sets; stored [] stays []', () => {
    assert.deepEqual(WorkspaceSchema.path('agentToolSets').options.default(), ['todos', 'knowledge']);
    assert.deepEqual(agentToolSetsOf({}), ['todos', 'knowledge']);
    assert.deepEqual(agentToolSetsOf(null), ['todos', 'knowledge']);
    assert.deepEqual(agentToolSetsOf({ agentToolSets: [] }), []);
    assert.deepEqual(agentToolSetsOf({ agentToolSets: ['knowledge', 'bogus', 'knowledge'] }), ['knowledge']);
  });
  await check('update stores normalised agentToolSets; responses carry them (legacy -> both)', async () => {
    const ws = makeWorkspace();
    const svc = wsService([ws]);
    await svc.update(String(ws._id), { agentToolSets: ['knowledge', 'todos', 'knowledge'] });
    assert.deepEqual(ws.agentToolSets, ['todos', 'knowledge']);
    const legacy = { _id: oid(), projectId: PROJECT, name: 'l', location: 'container', toJSON() { return { _id: this._id, name: 'l' }; } };
    svc.findByProject = async () => [legacy, ws];
    const ctrl = new WorkspacesController(svc, {}, {}, {}, {}, {}, { findManyByIds: async () => [] });
    const list = await ctrl.findAll(PROJECT.toString());
    assert.deepEqual(list[0].agentToolSets, ['todos', 'knowledge']);
    assert.deepEqual((await ctrl.update(String(ws._id), { agentToolSets: [] })).agentToolSets, []);
  });
  await check('create passes agentToolSets through (normalised); without the field the schema default applies', async () => {
    const created = [];
    const model = { create: async (d) => { created.push(d); return { ...d, name: d.name }; } };
    const svc = new WorkspacesService(model, events, {});
    await svc.create({ projectId: String(PROJECT), name: 'a', agentToolSets: ['knowledge'] });
    await svc.create({ projectId: String(PROJECT), name: 'b' });
    assert.deepEqual(created[0].agentToolSets, ['knowledge']);
    assert.ok(!('agentToolSets' in created[1]));
  });

  // ---- chat sessions
  await check('create DTO accepts workspaceId/ideAgent, rejects malformed', async () => {
    assert.equal((await validate(plainToInstance(CreateChatSessionDto, { projectId: String(PROJECT), workspaceId: String(oid()), ideAgent: true }))).length, 0);
    assert.ok((await validate(plainToInstance(CreateChatSessionDto, { workspaceId: 'x', ideAgent: 'yes' }))).length >= 2);
  });
  await check('create ideAgent without workspaceId / without projectId -> 400', async () => {
    const { svc } = chatService(wsService([makeWorkspace()]));
    await rejectsWith(() => svc.createSession({ projectId: String(PROJECT) }, USER, 't', { ideAgent: true }), 400);
    await rejectsWith(() => svc.createSession({ customerId: String(oid()) }, USER, 't', { ideAgent: true, workspaceId: String(oid()) }), 400);
  });
  await check('create workspaceId without ideAgent -> 400', async () => {
    const { svc } = chatService(wsService([makeWorkspace()]));
    await rejectsWith(() => svc.createSession({ projectId: String(PROJECT) }, USER, 't', { workspaceId: String(oid()) }), 400);
  });
  await check('create ideAgent with a workspace of another project -> 400; unknown -> 404', async () => {
    const foreign = makeWorkspace({ projectId: OTHER_PROJECT });
    const { svc, model } = chatService(wsService([foreign]));
    await rejectsWith(() => svc.createSession({ projectId: String(PROJECT) }, USER, 't', { ideAgent: true, workspaceId: String(foreign._id) }), 400);
    await rejectsWith(() => svc.createSession({ projectId: String(PROJECT) }, USER, 't', { ideAgent: true, workspaceId: String(oid()) }), 404);
    assert.equal(model.store.length, 0);
  });
  await check('create ideAgent without project access -> 403', async () => {
    const ws = makeWorkspace();
    const { svc } = chatService(wsService([ws]));
    const actor = { userId: 'u', username: 'u', role: 'user', projectScopeMode: 'selected', allowedProjectIds: [] };
    await assert.rejects(() => RequestContext.run(actor, undefined, () => svc.createSession({ projectId: String(PROJECT) }, USER, 't', { ideAgent: true, workspaceId: String(ws._id) })));
  });
  await check('create ideAgent with own workspace stores workspaceId + ideAgent', async () => {
    const ws = makeWorkspace();
    const { svc } = chatService(wsService([ws]));
    const s = await svc.createSession({ projectId: String(PROJECT) }, USER, 't', { ideAgent: true, workspaceId: String(ws._id) });
    assert.equal(s.ideAgent, true);
    assert.equal(String(s.workspaceId), String(ws._id));
  });
  await check('list: without workspaceId hides ideAgent sessions; with it only that workspace', async () => {
    const wsA = makeWorkspace(), wsB = makeWorkspace();
    const { svc, model } = chatService(wsService([wsA, wsB]));
    const plain = await svc.createSession({ projectId: String(PROJECT) }, USER, 'plain');
    assert.equal(plain.ideAgent, undefined);
    const a = await svc.createSession({ projectId: String(PROJECT) }, USER, 'a', { ideAgent: true, workspaceId: String(wsA._id) });
    await svc.createSession({ projectId: String(PROJECT) }, USER, 'b', { ideAgent: true, workspaceId: String(wsB._id) });
    // legacy document: no ideAgent field at all
    model.store.push({ _id: oid(), title: 'legacy', userId: USER, projectId: String(PROJECT) });
    const dock = await svc.listSessions({ projectId: String(PROJECT) }, USER);
    assert.deepEqual(dock.map((s) => s.title).sort(), ['legacy', 'plain']);
    const forA = await svc.listSessions({ projectId: String(PROJECT) }, USER, { workspaceId: String(wsA._id) });
    assert.deepEqual(forA.map((s) => String(s._id)), [String(a._id)]);
    await rejectsWith(() => svc.listSessions({ projectId: String(PROJECT) }, USER, { workspaceId: 'zzz' }), 400);
    await rejectsWith(() => svc.listSessions({ customerId: String(oid()) }, USER, { workspaceId: String(wsA._id) }), 400);
  });

  await check('list with workspaceId leaves the messages out; the ChatDock list keeps them', async () => {
    const ws = makeWorkspace();
    const { svc, model } = chatService(wsService([ws]));
    await svc.listSessions({ projectId: String(PROJECT) }, USER, { workspaceId: String(ws._id) });
    await svc.listSessions({ projectId: String(PROJECT) }, USER);
    assert.deepEqual(model.projections, [{ messages: 0 }, undefined]);
  });
  await check('T-542: deleting a workspace removes only its IDE agent sessions', async () => {
    const wsA = makeWorkspace(), wsB = makeWorkspace();
    const { svc, model } = chatService(wsService([wsA, wsB]));
    await svc.createSession({ projectId: String(PROJECT) }, USER, 'plain');
    await svc.createSession({ projectId: String(PROJECT) }, USER, 'a1', { ideAgent: true, workspaceId: String(wsA._id) });
    await svc.createSession({ projectId: String(PROJECT) }, 'other-user', 'a2', { ideAgent: true, workspaceId: String(wsA._id) });
    await svc.createSession({ projectId: String(PROJECT) }, USER, 'b', { ideAgent: true, workspaceId: String(wsB._id) });
    // An update or another entity's delete with the same id must not cascade.
    await svc.onProjectChange({ projectId: String(PROJECT), entity: 'workspace', action: 'updated', entityId: String(wsA._id) });
    await svc.onProjectChange({ projectId: String(PROJECT), entity: 'todo', action: 'deleted', entityId: String(wsA._id) });
    assert.equal(model.store.length, 4);
    await svc.onProjectChange({ projectId: String(PROJECT), entity: 'workspace', action: 'deleted', entityId: String(wsA._id) });
    assert.deepEqual(model.store.map((d) => d.title).sort(), ['b', 'plain']);
  });
  await check('T-542: a malformed workspace id cascades nothing and does not throw', async () => {
    const ws = makeWorkspace();
    const { svc, model } = chatService(wsService([ws]));
    await svc.createSession({ projectId: String(PROJECT) }, USER, 'a', { ideAgent: true, workspaceId: String(ws._id) });
    await svc.onProjectChange({ projectId: String(PROJECT), entity: 'workspace', action: 'deleted', entityId: '{"$ne":null}' });
    assert.equal(model.store.length, 1);
  });

  await check('M5: history user -> tool-only assistant -> user replays alternating roles with a tool summary', async () => {
    const { ChatContextService } = loadCompiled('chat/chat-context.service.js');
    const { summarizeToolCalls, TOOL_SUMMARY_MAX_CHARS } = loadCompiled('chat/chat-history-replay.js');
    const ctx = new ChatContextService(
      { findById: async () => ({ name: 'P', techStack: [], description: '' }) },
      {},
      { search: async () => [] },
      { buildRolePromptBlock: () => '' },
    );
    const history = [
      { role: 'user', content: 'Mach greet freundlicher' },
      {
        role: 'assistant', content: '', toolCalls: [
          { id: 'a', name: 'ws_read', arguments: '{"path":"greet.js"}', success: true },
          { id: 'b', name: 'ws_edit', arguments: '{"path":"greet.js","oldText":"x","newText":"y"}', success: true },
          { id: 'c', name: 'ws_exec', arguments: '{"command":"npm test"}', success: false },
        ],
      },
      { role: 'user', content: 'Und jetzt?' },
      { role: 'assistant', content: 'Fertig.' },
      { role: 'system', content: 'ignored' },
    ];
    const built = await ctx.build({ projectId: String(PROJECT) }, 'weiter', history, { historyLimit: 10 });
    const roles = built.messages.map((m) => m.role);
    assert.deepEqual(roles, ['system', 'user', 'assistant', 'user', 'assistant', 'user']);
    assert.equal(built.messages[2].content, '[Werkzeuge: ws_read greet.js ✓, ws_edit greet.js ✓, ws_exec npm test ✗]');
    // An assistant turn with neither text nor tool calls is still dropped (providers refuse empty messages).
    const { historyToLlmMessages } = loadCompiled('chat/chat-history-replay.js');
    assert.deepEqual(historyToLlmMessages([{ role: 'user', content: 'a' }, { role: 'assistant', content: ' ' }], 10), [{ role: 'user', content: 'a' }]);
    // Bounded, whatever the number of calls.
    const many = summarizeToolCalls(Array.from({ length: 200 }, (_, i) => ({ name: 'ws_read', arguments: JSON.stringify({ path: `dir/${'x'.repeat(80)}-${i}` }), success: true })));
    assert.ok(many.length <= TOOL_SUMMARY_MAX_CHARS, String(many.length));
    assert.match(many, /… \+\d+\]$/);
  });

  await check('M6 (T-562): failed tool-only turn replays the tool summary plus the cut-off marker', async () => {
    const { historyToLlmMessages, TOOL_SUMMARY_MAX_CHARS } = loadCompiled('chat/chat-history-replay.js');
    const { markInterruptedTurn, isBareInterruptedMarker } = loadCompiled('chat/interrupted-turn.js');
    const marker = markInterruptedTurn('', 'Anthropic stream error (overloaded_error): Overloaded');
    assert.equal(marker, '[Antwort abgebrochen: Anthropic stream error (overloaded_error): Overloaded]');
    assert.equal(isBareInterruptedMarker(marker), true);
    const calls = [
      { id: 'a', name: 'ws_write', arguments: '{"path":"a.js","content":"x"}', success: true },
      { id: 'b', name: 'ws_exec', arguments: '{"command":"npm test"}', success: true },
    ];
    const out = historyToLlmMessages([
      { role: 'user', content: 'Bau a.js' },
      { role: 'assistant', content: marker, toolCalls: calls },
      { role: 'user', content: 'weiter' },
    ], 10);
    assert.deepEqual(out.map((m) => m.role), ['user', 'assistant', 'user']);
    assert.equal(out[1].content, `[Werkzeuge: ws_write a.js ✓, ws_exec npm test ✓]\n${marker}`);
    // The summary keeps its own budget; the marker comes after it.
    const many = Array.from({ length: 200 }, (_, i) => ({ name: 'ws_read', arguments: JSON.stringify({ path: `d/${'x'.repeat(80)}-${i}` }), success: true }));
    const long = historyToLlmMessages([{ role: 'user', content: 'q' }, { role: 'assistant', content: marker, toolCalls: many }], 10)[1].content;
    const [summary, tail] = long.split('\n');
    assert.ok(summary.length <= TOOL_SUMMARY_MAX_CHARS, String(summary.length));
    assert.equal(tail, marker);
    // Text plus marker replays as stored (the text carries the turn).
    const withText = markInterruptedTurn('Die halbe', 'x');
    assert.equal(isBareInterruptedMarker(withText), false);
    assert.equal(historyToLlmMessages([{ role: 'user', content: 'q' }, { role: 'assistant', content: withText, toolCalls: calls }], 10)[1].content, withText);
    // Marker text without tool calls replays as stored.
    assert.equal(historyToLlmMessages([{ role: 'user', content: 'q' }, { role: 'assistant', content: marker }], 10)[1].content, marker);
  });

  await check('M7 (T-562): the marker reason is plain text, bracket-safe and capped', async () => {
    const { markInterruptedTurn, isBareInterruptedMarker } = loadCompiled('chat/interrupted-turn.js');
    const m = markInterruptedTurn('', 'bad ] input [x](https://e.example) `code` **bold** ~~s~~ <https://a.example>\nline2');
    assert.equal(m, "[Antwort abgebrochen: bad ) input (x)(https://e.example) 'code' bold s (https://a.example) line2]");
    assert.equal(isBareInterruptedMarker(m), true);
    const inner = m.slice('[Antwort abgebrochen: '.length, -1);
    assert.ok(!/[[\]`<>*~\n]/.test(inner), inner);
    const capped = markInterruptedTurn('', 'y'.repeat(1000));
    assert.equal(capped.length, '[Antwort abgebrochen: '.length + 200 + 1);
    assert.ok(capped.endsWith('…]'));
    assert.equal(markInterruptedTurn('', ' \n '), '[Antwort abgebrochen: Fehler]');
  });

  console.log(`\n${total - failures}/${total} checks passed`);
  process.exit(failures ? 1 : 0);
})();
