#!/usr/bin/env node
/*
 * ChatDock model (T-533, Task 1): dock sessions without project/customer,
 * per-message place, turnsOf, listMine, autoTitle, removePlaceTurns cascade
 * (dock and legacy sessions, title reset), updateTitle scope check.
 * Loads from dist/ (run `npm run build` first). No database: filters of the
 * fake model are evaluated with `sift`.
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

const { ChatService } = loadCompiled('chat/chat.service.js');
const { isDockSession, turnsOf } = loadCompiled('chat/chat-place.js');
const { ChatSessionSchema } = loadCompiled('chat/schemas/chat-session.schema.js');
const { RequestContext } = loadCompiled('common/request-context.js');

let failures = 0, total = 0;
async function check(label, fn) {
  total += 1;
  try { await fn(); console.log(`✓ ${label}`); }
  catch (err) { failures += 1; console.error(`✗ ${label}\n    ${err && err.stack ? err.stack : err}`); }
}
const statusOf = (e) => (typeof e.getStatus === 'function' ? e.getStatus() : e.status);
const oid = () => new mongoose.Types.ObjectId();
const A = oid(), B = oid();
const U = oid().toString();

function makeModel() {
  const store = [];
  return {
    store,
    create: async (d) => { const s = { _id: oid(), title: 't', createdAt: new Date(), updatedAt: new Date(), ...d }; store.push(s); return s; },
    find(filter) {
      let docs = store.filter(sift(filter));
      const chain = {
        sort: () => { docs = [...docs].sort((x, y) => y.updatedAt - x.updatedAt); return chain; },
        limit: (n) => { docs = docs.slice(0, n); return chain; },
        lean: () => chain,
        exec: async () => docs.map((d) => {
          d.save = async () => d;
          return d;
        }),
      };
      return chain;
    },
    findById: (id) => ({ exec: async () => store.find((d) => String(d._id) === String(id)) || null }),
    findOneAndUpdate: (filter, update) => ({
      exec: async () => {
        const d = store.find((x) => String(x._id) === String(filter._id) && (!filter.userId || String(x.userId) === String(filter.userId)));
        if (!d) return null;
        Object.assign(d, update);
        return d;
      },
    }),
    findOneAndDelete: (filter) => ({
      exec: async () => {
        const i = store.findIndex((x) => String(x._id) === String(filter._id) && (!filter.userId || String(x.userId) === String(filter.userId)));
        return i < 0 ? null : store.splice(i, 1)[0];
      },
    }),
    updateOne: (filter, update) => ({
      exec: async () => {
        const d = store.find(sift(filter));
        if (!d) return { modifiedCount: 0 };
        Object.assign(d, update.$set || {});
        return { modifiedCount: 1 };
      },
    }),
  };
}
const events = { emit() {} };
const mk = () => { const model = makeModel(); return { model, svc: new ChatService(model, {}, events, undefined) }; };
const msg = (role, content, place) => ({ role, content, ...(place ? { place } : {}) });
const pa = { projectId: A, label: 'Alpha', page: 'todos' };
const pb = { projectId: B, label: 'Beta' };

(async () => {
  await check('schema: place subdocument and listMine index', () => {
    assert.ok(ChatSessionSchema.indexes().some(([k]) => k.userId === 1 && k.ideAgent === 1 && k.updatedAt === -1));
  });

  await check('createSession without owner creates a dock session', async () => {
    const { svc } = mk();
    const s = await svc.createSession({}, U);
    assert.equal(s.projectId, undefined);
    assert.equal(s.customerId, undefined);
    assert.equal(isDockSession(s), true);
    assert.equal(isDockSession({ projectId: A }), false);
    assert.equal(isDockSession({ customerId: B }), false);
    assert.equal(isDockSession({ ideAgent: true }), false);
  });

  await check('ideAgent without project is rejected', async () => {
    const { svc } = mk();
    let err;
    try { await svc.createSession({}, U, undefined, { ideAgent: true, workspaceId: String(oid()) }); } catch (e) { err = e; }
    assert.ok(err); assert.equal(statusOf(err), 400);
  });

  await check('turnsOf groups user message + following non-user messages', () => {
    const t = turnsOf([msg('system', 's'), msg('user', 'u1', pa), msg('assistant', 'a1'), msg('assistant', 'a2'), msg('user', 'u2', pb), msg('assistant', 'a3')]);
    assert.deepEqual(t, [{ start: 0, end: 0 }, { place: pa, start: 1, end: 3 }, { place: pb, start: 4, end: 5 }]);
    assert.deepEqual(turnsOf([]), []);
    assert.deepEqual(turnsOf([msg('user', 'x')]), [{ start: 0, end: 0 }]);
  });

  await check('listMine: dock + legacy, no ideAgent, newest first, lastPlaceLabel', async () => {
    const { svc, model } = mk();
    const d = (over) => model.store.push({ _id: oid(), title: 't', userId: U, messages: [], archived: false, ...over });
    d({ title: 'old', updatedAt: new Date(1000), projectId: A, messages: [msg('user', 'q', pa), msg('assistant', 'r')] });
    d({ title: 'dock', updatedAt: new Date(3000), messages: [msg('user', 'q1', pa), msg('assistant', 'r'), msg('user', 'q2', pb), msg('assistant', 'r')] });
    d({ title: 'ide', updatedAt: new Date(4000), ideAgent: true, projectId: A });
    d({ title: 'arch', updatedAt: new Date(5000), archived: true });
    d({ title: 'other', updatedAt: new Date(6000), userId: String(oid()) });
    d({ title: 'legacy-noflag', updatedAt: new Date(2000), customerId: B });
    const list = await svc.listMine(U);
    assert.deepEqual(list.map((s) => s.title), ['dock', 'legacy-noflag', 'old']);
    assert.equal(list[0].lastPlaceLabel, 'Beta');
    assert.equal(list[1].lastPlaceLabel, undefined);
    assert.equal(list[2].lastPlaceLabel, 'Alpha');
    assert.equal(list[0].messages, undefined);
    assert.equal((await svc.listMine(U, { limit: 1 })).length, 1);
  });

  await check('listMine for a narrowed actor: no out-of-scope sessions, labels or titles', async () => {
    const { svc, model } = mk();
    const d = (over) => model.store.push({ _id: oid(), title: 't', userId: U, messages: [], archived: false, ...over });
    d({ title: 'legacy-b', updatedAt: new Date(6000), projectId: B, messages: [msg('user', 'q', pb)] });
    d({ title: 'dock-last-b', updatedAt: new Date(5000), messages: [msg('user', 'q1', pa), msg('assistant', 'r'), msg('user', 'q2', pb)] });
    d({ title: 'Geheime erste Frage', updatedAt: new Date(4000), messages: [msg('user', 'q1', pb), msg('assistant', 'r'), msg('user', 'q2', pa)] });
    d({ title: 'legacy-a', updatedAt: new Date(3000), projectId: A, messages: [msg('user', 'q', pa)] });
    d({ title: 'legacy-cust', updatedAt: new Date(2000), customerId: oid(), messages: [] });
    const actor = { userId: U, username: 'u', role: 'admin', projectScopeMode: 'allowlist', allowedProjectIds: [String(A)], customerScopeMode: 'none' };
    const list = await RequestContext.run(actor, undefined, () => svc.listMine(U));
    assert.deepEqual(list.map((s) => s.title), ['dock-last-b', 'Gespräch', 'legacy-a']);
    assert.equal(list[0].lastPlaceLabel, undefined, 'label of a hidden place');
    assert.equal(list[1].lastPlaceLabel, 'Alpha');
    assert.equal(JSON.stringify(list).includes(String(B)), false);
    // The limit counts visible sessions only.
    const two = await RequestContext.run(actor, undefined, () => svc.listMine(U, { limit: 2 }));
    assert.deepEqual(two.map((s) => s.title), ['dock-last-b', 'Gespräch']);
    // Unrestricted actor sees everything (sanity).
    const all = await RequestContext.run({ ...actor, projectScopeMode: 'all', customerScopeMode: 'all' }, undefined, () => svc.listMine(U));
    assert.equal(all.length, 5);
    assert.equal(all[2].title, 'Geheime erste Frage');
  });

  await check('autoTitle shortens to 60 chars + ellipsis, keeps custom titles', async () => {
    const { svc, model } = mk();
    const s = await svc.createSession({}, U);
    model.store[0].title = svc.defaultTitle();
    const input = 'Wie funktioniert die Replikation zwischen zwei Instanzen mit Peer-Modus?';
    assert.ok(input.length > 60);
    await svc.autoTitle(String(s._id), `  ${input}\n`);
    assert.equal(model.store[0].title, 'Wie funktioniert die Replikation zwischen zwei Instanzen mi…');
    await svc.autoTitle(String(s._id), 'Anderer Titel');
    assert.equal(model.store[0].title, 'Wie funktioniert die Replikation zwischen zwei Instanzen mi…');
    const s2 = await svc.createSession({}, U, 'Mein Titel');
    await svc.autoTitle(String(s2._id), 'abc');
    assert.equal(model.store[1].title, 'Mein Titel');
    model.store[0].title = svc.defaultTitle();
    await svc.autoTitle(String(s._id), 'zeile eins\nzeile zwei');
    assert.equal(model.store[0].title, 'zeile eins zeile zwei');
  });

  await check('removePlaceTurns removes only the turns of that place', async () => {
    const { svc, model } = mk();
    model.store.push({ _id: oid(), title: 'x', userId: U, messages: [msg('user', 'u1', pa), msg('assistant', 'a1'), msg('user', 'u2', pb), msg('assistant', 'a2')] });
    model.store.push({ _id: oid(), title: 'y', userId: U, messages: [msg('user', 'u', pb), msg('assistant', 'a')] });
    model.store.push({ _id: oid(), title: 'ide', userId: U, ideAgent: true, projectId: A, messages: [msg('user', 'u', pa)] });
    assert.equal(await svc.removePlaceTurns('project', String(A)), 1);
    assert.deepEqual(model.store[0].messages.map((m) => m.content), ['u2', 'a2']);
    assert.equal(model.store[1].messages.length, 2);
    assert.equal(model.store[2].messages.length, 1);
    await assert.rejects(() => svc.removePlaceTurns('project', 'bad'));
  });

  await check('removePlaceTurns also cleans legacy sessions continued from that place', async () => {
    const { svc, model } = mk();
    const P1 = oid();
    model.store.push({ _id: oid(), title: 'legacy', userId: U, projectId: P1, messages: [msg('user', 'u0'), msg('assistant', 'a0'), msg('user', 'u1', pb), msg('assistant', 'a1')] });
    model.store.push({ _id: oid(), title: 'cust', userId: U, customerId: oid(), messages: [msg('user', 'u', pa), msg('user', 'v', pb), msg('assistant', 'b')] });
    assert.equal(await svc.removePlaceTurns('project', String(B)), 2);
    assert.deepEqual(model.store[0].messages.map((m) => m.content), ['u0', 'a0']);
    assert.equal(model.store[0].title, 'legacy', 'first question kept: title kept');
    assert.deepEqual(model.store[1].messages.map((m) => m.content), ['u']);
  });

  await check('removePlaceTurns: removed first question -> default title instead of the derived one', async () => {
    const { svc, model } = mk();
    model.store.push({ _id: oid(), title: 'Frage aus Beta', userId: U, messages: [msg('user', 'u1', pb), msg('assistant', 'a1'), msg('user', 'u2', pa)] });
    assert.equal(await svc.removePlaceTurns('project', String(B)), 1);
    assert.deepEqual(model.store[0].messages.map((m) => m.content), ['u2']);
    assert.match(model.store[0].title, /^Chat \d{2}\.\d{2}\.\d{4}/);
  });

  await check('updateTitle: same owner/scope check as findById (narrowed actor -> 403, nothing renamed)', async () => {
    const { svc, model } = mk();
    model.store.push({ _id: oid(), title: 'alt', userId: U, projectId: B, messages: [] });
    const actor = { userId: U, username: 'u', role: 'admin', projectScopeMode: 'allowlist', allowedProjectIds: [String(A)], customerScopeMode: 'none' };
    let err;
    try { await RequestContext.run(actor, undefined, () => svc.updateTitle(String(model.store[0]._id), 'neu', U)); } catch (e) { err = e; }
    assert.ok(err); assert.equal(statusOf(err), 403);
    assert.equal(model.store[0].title, 'alt');
    let notFound;
    try { await svc.updateTitle(String(model.store[0]._id), 'neu', String(oid())); } catch (e) { notFound = e; }
    assert.equal(statusOf(notFound), 404);
    await svc.updateTitle(String(model.store[0]._id), ' neu ', U);
    assert.equal(model.store[0].title, 'neu');
  });

  await check('deleteSession: owner+scope check (restricted -> 403 and kept, in scope ok, dock ok, foreign owner -> 404)', async () => {
    const { svc, model } = mk();
    const actor = { userId: U, username: 'u', role: 'admin', projectScopeMode: 'allowlist', allowedProjectIds: [String(A)], customerScopeMode: 'none' };
    const asActor = (fn) => RequestContext.run(actor, undefined, fn);
    const out = { _id: oid(), title: 'b', userId: U, projectId: B, messages: [] };
    const inn = { _id: oid(), title: 'a', userId: U, projectId: A, messages: [] };
    const dock = { _id: oid(), title: 'd', userId: U, messages: [msg('user', 'q', pb), msg('assistant', 'r')] };
    model.store.push(out, inn, dock);
    let err;
    try { await asActor(() => svc.deleteSession(String(out._id), U)); } catch (e) { err = e; }
    assert.ok(err); assert.equal(statusOf(err), 403);
    assert.equal(model.store.length, 3);
    await asActor(() => svc.deleteSession(String(inn._id), U));
    assert.ok(!model.store.includes(inn));
    await asActor(() => svc.deleteSession(String(dock._id), U));
    assert.ok(!model.store.includes(dock));
    err = undefined;
    try { await asActor(() => svc.deleteSession(String(out._id), String(oid()))); } catch (e) { err = e; }
    assert.ok(err); assert.equal(statusOf(err), 404);
    assert.ok(model.store.includes(out));
  });

  await check('cascade: project/customer deleted events, errors only logged', async () => {
    const { svc, model } = mk();
    const cust = oid();
    model.store.push({ _id: oid(), title: 'x', userId: U, messages: [msg('user', 'u1', { customerId: cust, label: 'K' }), msg('assistant', 'a1'), msg('user', 'u2', pb), msg('assistant', 'a2')] });
    await svc.onProjectChange({ projectId: null, entity: 'customer', action: 'updated', entityId: String(cust) });
    assert.equal(model.store[0].messages.length, 4);
    await svc.onProjectChange({ projectId: null, entity: 'customer', action: 'deleted', entityId: String(cust) });
    assert.deepEqual(model.store[0].messages.map((m) => m.content), ['u2', 'a2']);
    model.store.push({ _id: oid(), title: 'y', userId: U, messages: [msg('user', 'u', pb), msg('assistant', 'a')] });
    // project cascade: deleteMany is absent on the fake, so removeByProject throws; must not propagate
    await svc.onProjectChange({ projectId: String(B), entity: 'project', action: 'deleted', entityId: String(B) });
  });

  console.log(`\n${total - failures}/${total} checks passed`);
  process.exit(failures ? 1 : 0);
})();
