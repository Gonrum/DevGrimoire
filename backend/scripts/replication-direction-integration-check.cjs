#!/usr/bin/env node
/*
 * M-41 (T-367, T-368): the shared inbound path of both engines against a real
 * MongoDB with the real schemas and unique indexes.
 *
 * Proven, through ReplicationSyncApplyService (log engine) and
 * ReplicationReceiveService (legacy engine):
 *   - direction: an existing container only takes changes when it allows
 *     inbound; its own replicationConfig is never overwritten by the sender's
 *   - bootstrap: an unknown container arrives only if the sender pushes it,
 *     and gets the MIRRORED direction (sender push → here pull)
 *   - customer scope: customer, contacts and customer-only todos follow the
 *     customer's direction; a customer↔project link needs BOTH ends
 *   - members of a container bootstrapped earlier in the same batch pass
 *   - todo number clash: smaller id keeps the number, the local loser is
 *     renumbered (counter raised), an incoming loser is refused
 *   - one-per-project entity (soul): the smaller id keeps the slot
 *   - business-key merge, both outcomes: local id smaller → incoming id
 *     becomes an alias, its members land on the local project; incoming id
 *     smaller → the local project and every reference move to it
 *     (transaction), user access lists included
 *   - merge refused when the local namesake does not accept inbound
 *   - backfill writes the container and its members into the log, in order
 *
 * Needs MONGODB_TEST_URI (throw-away database, dropped afterwards; the
 * merge uses a transaction, so a replica set is required). Run after
 * `npm run build`.
 */
const assert = require('node:assert/strict');
const path = require('node:path');

const uri = process.env.MONGODB_TEST_URI;
if (!uri) {
  console.log('(übersprungen: MONGODB_TEST_URI nicht gesetzt)');
  process.exit(0);
}

const mongoose = require(path.resolve(__dirname, '..', 'node_modules', 'mongoose'));
require(path.resolve(__dirname, '..', 'node_modules', '@nestjs/common')).Logger.overrideLogger(['error']);
const { Types } = mongoose;
const dist = (rel) => require(path.resolve(__dirname, '..', 'dist', rel));

const { ReplicationScopeService } = dist('replication/replication-scope.service');
const { ReplicationMergeService } = dist('replication/replication-merge.service');
const { ReplicationInboundService } = dist('replication/replication-inbound.service');
const { ReplicationSyncApplyService } = dist('replication/replication-sync-apply.service');
const { ReplicationReceiveService } = dist('replication/replication-receive.service');
const { ReplicationBackfillService } = dist('replication/replication-backfill.service');
const { ReplicationCounterService } = dist('replication/replication-counter.service');
const { ReplicationLogMutex } = dist('replication/replication-log-mutex');
const { REPL_INSTANCE_ID, REPL_ENGINE } = dist('replication/replication.constants');
const schemas = [
  ['projects/schemas/project.schema', 'Project'],
  ['customers/schemas/customer.schema', 'Customer'],
  ['customers/schemas/customer-project-link.schema', 'CustomerProjectLink'],
  ['contacts/schemas/contact.schema', 'Contact'],
  ['todos/schemas/todo.schema', 'Todo'],
  ['souls/schemas/soul.schema', 'Soul'],
  ['replication/schemas/replication-merge.schema', 'ReplicationMerge'],
  ['replication/schemas/replication-applied.schema', 'ReplicationApplied'],
  ['replication/schemas/replication-log.schema', 'ReplicationLog'],
  ['replication/schemas/replication-counter.schema', 'ReplicationCounter'],
];

let passed = 0;
let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`✗ ${name}\n    ${err && err.stack ? err.stack : err}`);
  }
}

const SELF = 'aaaaaaaa-0000-4000-8000-000000000000';
const PEER = 'bbbbbbbb-0000-4000-8000-000000000000';
const wire = (v) => JSON.parse(JSON.stringify(v));
/** Ids with a chosen order: low() < high() always. */
let counter = 0;
const low = () => new Types.ObjectId(`00000000${String(++counter).padStart(16, '0')}`);
const high = () => new Types.ObjectId(`ffffffff${String(++counter).padStart(16, '0')}`);

(async () => {
  const dbName = `dg_m41_${Date.now()}`;
  const conn = await mongoose.createConnection(uri, { dbName, serverSelectionTimeoutMS: 5000 }).asPromise();
  try {
    const models = {};
    for (const [file, cls] of schemas) {
      const mod = dist(file);
      models[cls] = conn.model(cls, mod[`${cls}Schema`]);
      await models[cls].init();
    }
    const db = conn.db;
    const settings = { get: async (k) => ({ [REPL_INSTANCE_ID]: SELF, [REPL_ENGINE]: 'log' })[k] ?? null };
    const scope = new ReplicationScopeService(conn);
    const merge = new ReplicationMergeService(conn, models.ReplicationMerge);
    const refreshed = [];
    const backfillStub = { refresh: async (kind, id) => { refreshed.push(`${kind}:${id}`); return { engine: 'log' }; } };
    const inbound = new ReplicationInboundService(conn, scope, merge, backfillStub);
    const apply = new ReplicationSyncApplyService(conn, models.ReplicationApplied, settings, inbound);
    const receive = new ReplicationReceiveService(conn, settings, { isEnabled: () => false }, inbound);

    let seq = 0;
    const entry = (collection, doc, op = 'upsert') => ({
      seq: ++seq,
      collection,
      documentId: String(doc._id),
      op,
      document: op === 'delete' ? null : wire(doc),
      projectId: doc.projectId ? String(doc.projectId) : null,
      projectIds: null,
      customerId: doc.customerId ? String(doc.customerId) : null,
      originInstanceId: PEER,
      updatedAtMs: doc.updatedAt ? new Date(doc.updatedAt).getTime() : null,
      deletedAtMs: op === 'delete' ? Date.now() : null,
    });
    const applyOne = async (collection, doc, op) => apply.applyEntry(entry(collection, doc, op));
    const t = (s) => new Date(`2026-12-07T${s}Z`);
    const cfg = (direction) => ({ enabled: direction !== 'off', direction });
    const insertProject = (name, direction, id = new Types.ObjectId()) =>
      db.collection('projects').insertOne({ _id: id, name, replicationConfig: cfg(direction), updatedAt: t('08:00:00') })
        .then(() => id);

    await check('Schema: Projekt und Kunde speichern replicationConfig über Mongoose (strict)', async () => {
      // The services write through the models; a field missing from the
      // schema would be dropped silently.
      for (const [Model, doc] of [
        [models.Project, { name: 'schema-projekt' }],
        [models.Customer, { name: 'Schema Kunde' }],
      ]) {
        const created = await Model.create(doc);
        await Model.findByIdAndUpdate(created._id, { replicationConfig: cfg('pull') }).exec();
        const raw = await db.collection(Model.collection.collectionName).findOne({ _id: created._id });
        assert.deepEqual(raw.replicationConfig, { enabled: true, direction: 'pull' }, Model.modelName);
      }
    });

    // ── direction on existing containers ───────────────────
    await check('Existierendes Projekt „push": eingehende Änderung wird abgelehnt', async () => {
      const id = await insertProject('nur-senden', 'push');
      const res = await applyOne('projects', { _id: id, name: 'nur-senden', note: 'peer', replicationConfig: cfg('both'), updatedAt: t('09:00:00') });
      assert.equal(res.outcome, 'skipped_optin');
      const doc = await db.collection('projects').findOne({ _id: id });
      assert.equal(doc.note, undefined);
    });

    await check('Existierendes Projekt „pull": angewendet, lokale Richtung bleibt', async () => {
      const id = await insertProject('nur-empfangen', 'pull');
      const res = await applyOne('projects', { _id: id, name: 'nur-empfangen', note: 'peer', replicationConfig: cfg('push'), updatedAt: t('09:00:00') });
      assert.equal(res.outcome, 'applied');
      const doc = await db.collection('projects').findOne({ _id: id });
      assert.equal(doc.note, 'peer');
      assert.equal(doc.replicationConfig.direction, 'pull', 'Senderrichtung darf die lokale nicht überschreiben');
    });

    await check('Todo folgt der Projektrichtung (push → abgelehnt, both → angewendet, unbekannt → abgelehnt)', async () => {
      const pushOnly = await insertProject('todo-push', 'push');
      const both = await insertProject('todo-both', 'both');
      const mk = (projectId, number) => ({ _id: new Types.ObjectId(), projectId, title: 'x', number, displayNumber: `T-${number}`, updatedAt: t('09:00:00') });
      assert.equal((await applyOne('todos', mk(pushOnly, 1))).outcome, 'skipped_optin');
      assert.equal((await applyOne('todos', mk(both, 1))).outcome, 'applied');
      assert.equal((await applyOne('todos', mk(new Types.ObjectId(), 1))).outcome, 'skipped_optin');
    });

    await check('Delete: nur bei Eingangsrichtung; fehlt das Dokument, ist es ein No-op', async () => {
      const pushOnly = await insertProject('del-push', 'push');
      const todo = { _id: new Types.ObjectId(), projectId: pushOnly, title: 'bleibt', updatedAt: t('08:00:00') };
      await db.collection('todos').insertOne(todo);
      assert.equal((await applyOne('todos', todo, 'delete')).outcome, 'skipped_optin');
      assert.ok(await db.collection('todos').findOne({ _id: todo._id }));
      assert.equal((await applyOne('todos', { _id: new Types.ObjectId() }, 'delete')).outcome, 'applied');
    });

    // ── bootstrap ──────────────────────────────────────────
    await check('Bootstrap: Sender „push" → hier angelegt mit gespiegelter Richtung „pull"', async () => {
      const id = new Types.ObjectId();
      const res = await applyOne('projects', { _id: id, name: 'neu-vom-peer', replicationConfig: cfg('push'), updatedAt: t('09:00:00') });
      assert.equal(res.outcome, 'applied');
      const doc = await db.collection('projects').findOne({ _id: id });
      assert.equal(doc.replicationConfig.direction, 'pull');
      assert.equal(doc.replicationConfig.enabled, true);
    });

    await check('Bootstrap: Sender „pull" oder „off" sendet nicht → nicht angelegt', async () => {
      for (const d of ['pull', 'off']) {
        const id = new Types.ObjectId();
        const res = await applyOne('projects', { _id: id, name: `kein-bootstrap-${d}`, replicationConfig: cfg(d), updatedAt: t('09:00:00') });
        assert.equal(res.outcome, 'skipped_optin', d);
        assert.equal(await db.collection('projects').findOne({ _id: id }), null, d);
      }
    });

    await check('Altes Format { enabled: true } ohne direction gilt als „both"', async () => {
      const id = new Types.ObjectId();
      const res = await applyOne('projects', { _id: id, name: 'alt-format', replicationConfig: { enabled: true }, updatedAt: t('09:00:00') });
      assert.equal(res.outcome, 'applied');
      assert.equal((await db.collection('projects').findOne({ _id: id })).replicationConfig.direction, 'both');
    });

    await check('Batch: Mitglieder eines im selben Batch gebootstrappten Projekts kommen durch', async () => {
      const pid = new Types.ObjectId();
      const batch = await apply.beginBatch();
      const r1 = await apply.applyEntry(entry('projects', { _id: pid, name: 'batch-projekt', replicationConfig: cfg('both'), updatedAt: t('09:00:00') }), batch);
      const r2 = await apply.applyEntry(entry('todos', { _id: new Types.ObjectId(), projectId: pid, title: 'im batch', number: 1, updatedAt: t('09:00:00') }), batch);
      assert.deepEqual([r1.outcome, r2.outcome], ['applied', 'applied']);
      const todo = await db.collection('todos').findOne({ projectId: pid });
      assert.ok(todo.projectId instanceof Types.ObjectId, 'projectId als ObjectId gespeichert');
    });

    // ── customers ──────────────────────────────────────────
    await check('Kunde: Bootstrap, Kontakt und reines Kunden-Todo folgen der Kundenrichtung', async () => {
      const cid = new Types.ObjectId();
      assert.equal((await applyOne('customers', { _id: cid, name: 'Kunde Nord', status: 'active', replicationConfig: cfg('both'), updatedAt: t('09:00:00') })).outcome, 'applied');
      assert.equal((await db.collection('customers').findOne({ _id: cid })).replicationConfig.direction, 'both');
      assert.equal((await applyOne('contacts', { _id: new Types.ObjectId(), customerId: cid, name: 'Ada', updatedAt: t('09:00:00') })).outcome, 'applied');
      const todo = { _id: new Types.ObjectId(), customerId: cid, projectId: null, title: 'CT', number: 1, displayNumber: 'CT-1', updatedAt: t('09:00:00') };
      assert.equal((await applyOne('todos', todo)).outcome, 'applied');
      // Same for a customer that only sends from here.
      const sendOnly = new Types.ObjectId();
      await db.collection('customers').insertOne({ _id: sendOnly, name: 'Kunde Süd', replicationConfig: cfg('push') });
      assert.equal((await applyOne('contacts', { _id: new Types.ObjectId(), customerId: sendOnly, name: 'Bob', updatedAt: t('09:00:00') })).outcome, 'skipped_optin');
    });

    await check('Link Kunde↔Projekt braucht BEIDE Seiten mit Eingangsrichtung', async () => {
      const pid = await insertProject('link-projekt', 'both');
      const cOff = new Types.ObjectId();
      const cBoth = new Types.ObjectId();
      await db.collection('customers').insertMany([
        { _id: cOff, name: 'Link Kunde aus', replicationConfig: cfg('off') },
        { _id: cBoth, name: 'Link Kunde an', replicationConfig: cfg('both') },
      ]);
      const link = (customerId) => ({ _id: new Types.ObjectId(), customerId, projectId: pid, status: 'active', updatedAt: t('09:00:00') });
      assert.equal((await applyOne('customerprojectlinks', link(cOff))).outcome, 'skipped_optin');
      assert.equal((await applyOne('customerprojectlinks', link(cBoth))).outcome, 'applied');
    });

    // ── unique clashes ─────────────────────────────────────
    await check('Todo-Nummernkonflikt: eingehend kleinere Id → lokales Todo wird umnummeriert', async () => {
      const pid = await insertProject('nummern-a', 'both');
      const localId = high();
      await db.collection('todos').insertOne({ _id: localId, projectId: pid, title: 'lokal', number: 5, displayNumber: 'T-5', updatedAt: t('08:00:00') });
      await db.collection('counters').insertOne({ projectId: pid, customerId: null, entity: 'todo', seq: 5 });
      const incomingId = low();
      const res = await applyOne('todos', { _id: incomingId, projectId: pid, title: 'vom peer', number: 5, displayNumber: 'T-5', updatedAt: t('09:00:00') });
      assert.equal(res.outcome, 'applied');
      assert.equal((await db.collection('todos').findOne({ _id: incomingId })).number, 5);
      const moved = await db.collection('todos').findOne({ _id: localId });
      assert.equal(moved.number, 6);
      assert.equal(moved.displayNumber, 'T-6');
      const ctr = await db.collection('counters').findOne({ projectId: pid, entity: 'todo' });
      assert.ok(ctr.seq >= 6, `Zähler ${ctr.seq} muss >= 6 sein`);
    });

    await check('Todo-Nummernkonflikt: lokal kleinere Id → eingehendes abgelehnt (Ursprung nummeriert um)', async () => {
      const pid = await insertProject('nummern-b', 'both');
      const localId = low();
      await db.collection('todos').insertOne({ _id: localId, projectId: pid, title: 'lokal', number: 3, updatedAt: t('08:00:00') });
      const res = await applyOne('todos', { _id: high(), projectId: pid, title: 'vom peer', number: 3, updatedAt: t('09:00:00') });
      assert.equal(res.outcome, 'skipped_conflict');
      assert.equal((await db.collection('todos').findOne({ _id: localId })).title, 'lokal');
    });

    await check('Zähler wird nach replizierter Nummer angehoben ($max)', async () => {
      const pid = await insertProject('zaehler', 'both');
      await applyOne('todos', { _id: new Types.ObjectId(), projectId: pid, title: 'x', number: 40, updatedAt: t('09:00:00') });
      const ctr = await db.collection('counters').findOne({ projectId: pid, entity: 'todo' });
      assert.equal(ctr.seq, 40);
    });

    await check('Soul (eine pro Projekt): kleinere Id behält den Platz, neuerer Inhalt gewinnt', async () => {
      const pid = await insertProject('soul-projekt', 'both');
      const localId = high();
      await db.collection('souls').insertOne({ _id: localId, projectId: pid, content: 'lokal alt', updatedAt: t('08:00:00') });
      const incomingId = low();
      const res = await applyOne('souls', { _id: incomingId, projectId: pid, content: 'peer neu', updatedAt: t('09:00:00') });
      assert.equal(res.outcome, 'applied');
      const all = await db.collection('souls').find({ projectId: pid }).toArray();
      assert.equal(all.length, 1);
      assert.equal(String(all[0]._id), String(incomingId));
      assert.equal(all[0].content, 'peer neu');
    });

    await check('Umbenennung auf einen lokal vergebenen Namen → skipped_conflict statt Retry', async () => {
      await insertProject('Belegt', 'both');
      const id = await insertProject('Frei', 'both');
      const res = await applyOne('projects', { _id: id, name: 'Belegt', replicationConfig: cfg('both'), updatedAt: t('09:00:00') });
      assert.equal(res.outcome, 'skipped_conflict');
      assert.equal((await db.collection('projects').findOne({ _id: id })).name, 'Frei');
    });

    // ── business-key merge ─────────────────────────────────
    await check('Merge, lokale Id kleiner: Alias, Mitglieder landen beim lokalen Projekt', async () => {
      refreshed.length = 0;
      const localId = low();
      await insertProject('Acme', 'both', localId);
      const incomingId = high();
      const res = await applyOne('projects', { _id: incomingId, name: '  acme ', replicationConfig: cfg('both'), updatedAt: t('09:00:00') });
      assert.equal(res.outcome, 'skipped_merged');
      assert.equal(await db.collection('projects').findOne({ _id: incomingId }), null);
      assert.deepEqual(refreshed, [`project:${localId}`], 'lokales Projekt wird erneut gesendet');
      assert.equal(await merge.resolveAlias('project', String(incomingId)), String(localId));
      // A member addressed to the alias lands on the local project.
      const todoId = new Types.ObjectId();
      const r = await applyOne('todos', { _id: todoId, projectId: incomingId, title: 'über Alias', number: 99, updatedAt: t('09:00:00') });
      assert.equal(r.outcome, 'applied');
      assert.equal(String((await db.collection('todos').findOne({ _id: todoId })).projectId), String(localId));
      // And the alias itself is followed for the container on later updates.
      const r2 = await applyOne('projects', { _id: incomingId, name: 'Acme', note: 'update', replicationConfig: cfg('both'), updatedAt: t('10:00:00') });
      assert.equal(r2.outcome, 'applied');
      assert.equal((await db.collection('projects').findOne({ _id: localId })).note, 'update');
    });

    await check('Merge, eingehende Id kleiner: Projekt + alle Referenzen ziehen um (Transaktion)', async () => {
      const localId = high();
      await insertProject('Beta Projekt', 'both', localId);
      const todoId = new Types.ObjectId();
      await db.collection('todos').insertOne({ _id: todoId, projectId: localId, title: 'lokal', updatedAt: t('08:00:00') });
      await db.collection('researchtopics').insertOne({ _id: new Types.ObjectId(), scope: { projectIds: [localId, new Types.ObjectId()] } });
      await db.collection('users').insertOne({ _id: new Types.ObjectId(), username: 'scoped', allowedProjectIds: [String(localId)] });
      const incomingId = low();
      const res = await applyOne('projects', { _id: incomingId, name: 'beta projekt', replicationConfig: cfg('both'), updatedAt: t('09:00:00') });
      assert.equal(res.outcome, 'applied');
      assert.equal(await db.collection('projects').findOne({ _id: localId }), null, 'alte Id ist weg');
      const moved = await db.collection('projects').findOne({ _id: incomingId });
      assert.equal(moved.replicationConfig.direction, 'both', 'lokale Richtung zieht mit um');
      assert.equal(String((await db.collection('todos').findOne({ _id: todoId })).projectId), String(incomingId));
      const topic = await db.collection('researchtopics').findOne({ 'scope.projectIds': incomingId });
      assert.ok(topic, 'verschachteltes Array umgeschrieben');
      assert.equal(topic.scope.projectIds.length, 2, 'Array-Länge bleibt');
      const user = await db.collection('users').findOne({ username: 'scoped' });
      assert.equal(String(user.allowedProjectIds[0]), String(incomingId), 'Zugriffsliste (String-Form) umgeschrieben');
      assert.equal(await merge.resolveAlias('project', String(localId)), String(incomingId));
    });

    await check('Merge abgelehnt: gleichnamiges lokales Projekt ohne Eingangsrichtung', async () => {
      const localId = high();
      await insertProject('Gamma', 'push', localId);
      const incomingId = low();
      const res = await applyOne('projects', { _id: incomingId, name: 'GAMMA', replicationConfig: cfg('both'), updatedAt: t('09:00:00') });
      assert.equal(res.outcome, 'skipped_optin');
      assert.ok(await db.collection('projects').findOne({ _id: localId }), 'lokales Projekt unverändert');
      const rows = await merge.listRecent(10);
      assert.ok(rows.some((r) => r.action === 'conflict' && r.fromId === String(incomingId)), 'Konflikt protokolliert');
    });

    await check('Merge für Kunden: eingehende kleinere Id, Kontakte ziehen mit', async () => {
      const localId = high();
      await db.collection('customers').insertOne({ _id: localId, name: 'Delta AG', replicationConfig: cfg('both') });
      const contactId = new Types.ObjectId();
      await db.collection('contacts').insertOne({ _id: contactId, customerId: localId, name: 'Eve' });
      const incomingId = low();
      const res = await applyOne('customers', { _id: incomingId, name: 'delta ag', replicationConfig: cfg('both'), updatedAt: t('09:00:00') });
      assert.equal(res.outcome, 'applied');
      assert.equal(String((await db.collection('contacts').findOne({ _id: contactId })).customerId), String(incomingId));
    });

    // ── legacy engine (same inbound path) ──────────────────
    await check('Legacy-Empfang: gleiche Richtungsregel und Bootstrap mit Spiegelung', async () => {
      const pushOnly = await insertProject('legacy-push', 'push');
      const r1 = await receive.applyChange({
        event: { projectId: String(pushOnly), entity: 'todo', action: 'created', entityId: String(new Types.ObjectId()) },
        document: wire({ projectId: pushOnly, title: 'x', updatedAt: t('09:00:00') }),
        timestamp: t('09:00:00').toISOString(), sourceInstanceId: PEER,
      });
      assert.equal(r1.applied, false);
      const newId = new Types.ObjectId();
      const r2 = await receive.applyChange({
        event: { projectId: String(newId), entity: 'project', action: 'created', entityId: String(newId) },
        document: wire({ _id: newId, name: 'legacy-neu', replicationConfig: cfg('push'), updatedAt: t('09:00:00') }),
        timestamp: t('09:00:00').toISOString(), sourceInstanceId: PEER,
      });
      assert.equal(r2.applied, true);
      assert.equal((await db.collection('projects').findOne({ _id: newId })).replicationConfig.direction, 'pull');
    });

    await check('Legacy-Full-Sync: Kunde + Kontakte als ein Export, Scope je Dokument', async () => {
      const cid = new Types.ObjectId();
      const res = await receive.applyFullSync(wire({
        customer: { _id: cid, name: 'Full Sync Kunde', replicationConfig: cfg('push'), updatedAt: t('09:00:00') },
        contacts: [{ _id: new Types.ObjectId(), customerId: cid, name: 'C1', updatedAt: t('09:00:00') }],
        _sourceInstanceId: PEER,
      }));
      assert.equal(res.errors, 0);
      assert.equal(res.entities, 2);
      assert.equal((await db.collection('customers').findOne({ _id: cid })).replicationConfig.direction, 'pull');
    });

    // ── backfill ───────────────────────────────────────────
    await check('Backfill: Container zuerst, dann Mitglieder, fortlaufende seq, Refs gesetzt', async () => {
      const counterSvc = new ReplicationCounterService(models.ReplicationCounter);
      const fullSyncStub = { runFullSync: async () => ({}) };
      const backfill = new ReplicationBackfillService(conn, models.ReplicationLog, counterSvc, settings, new ReplicationLogMutex(), fullSyncStub);
      const pid = await insertProject('backfill-projekt', 'both');
      await db.collection('todos').insertMany([
        { _id: new Types.ObjectId(), projectId: pid, title: 'a', updatedAt: t('08:00:00') },
        { _id: new Types.ObjectId(), projectId: String(pid), title: 'b (String-Ref)', updatedAt: t('08:00:00') },
      ]);
      const res = await backfill.backfill('project', String(pid));
      assert.equal(res.entries, 3);
      const rows = await db.collection('replication_log').find({}).sort({ seq: 1 }).toArray();
      const mine = rows.filter((r) => r.projectId === String(pid) || String(r.documentId) === String(pid));
      assert.equal(mine.length, 3);
      assert.equal(mine[0].collection, 'projects', 'Container zuerst');
      for (let i = 1; i < mine.length; i++) assert.equal(mine[i].seq, mine[i - 1].seq + 1, 'lückenlose seq');
      assert.ok(mine.every((r) => r.originInstanceId === SELF));
      const viaRefresh = await backfill.refresh('project', String(pid));
      assert.equal(viaRefresh.engine, 'log');
    });
  } finally {
    await conn.dropDatabase().catch(() => {});
    await conn.close();
  }
  console.log(`\n${passed}/${passed + failed} passed`);
  process.exit(failed > 0 ? 1 : 0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
