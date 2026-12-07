'use strict';
// M-41 (T-367/T-368): pure units for replication direction and scope routing.
// Loads compiled dist/. Run: npm run check:replication-direction (after build).
const assert = require('node:assert/strict');
const { Types } = require('mongoose');
const D = require('../dist/replication/replication-direction.helpers');
const S = require('../dist/replication/replication-scope.helpers');

let passed = 0;
let failed = 0;
function check(label, fn) {
  try { fn(); passed++; console.log(`  ok  ${label}`); }
  catch (e) { failed++; console.error(`  FAIL ${label}\n       ${e.message}`); }
}

const DIRS = ['off', 'push', 'pull', 'both'];

check('resolveDirection: explicit direction wins over enabled', () => {
  assert.equal(D.resolveDirection({ enabled: true, direction: 'push' }), 'push');
  assert.equal(D.resolveDirection({ enabled: false, direction: 'both' }), 'both');
});
check('resolveDirection: legacy enabled → both/off', () => {
  assert.equal(D.resolveDirection({ enabled: true }), 'both');
  assert.equal(D.resolveDirection({ enabled: false }), 'off');
  assert.equal(D.resolveDirection({}), 'off');
});
check('resolveDirection: garbage never opens replication', () => {
  for (const v of [undefined, null, 'both', 1, [], { direction: 'BOTH' }, { enabled: 'true' }]) {
    assert.equal(D.resolveDirection(v), 'off', JSON.stringify(v));
  }
  // An unknown direction falls back to `enabled` — never to something wider.
  assert.equal(D.resolveDirection({ direction: 'sideways', enabled: false }), 'off');
});

check('allowsFlow: push/both send, pull/both receive', () => {
  assert.deepEqual(DIRS.filter((d) => D.allowsFlow(d, 'outbound')), ['push', 'both']);
  assert.deepEqual(DIRS.filter((d) => D.allowsFlow(d, 'inbound')), ['pull', 'both']);
});

check('intersection matrix 4×4: A→B flows iff A outbound AND B inbound', () => {
  const expected = {
    // sender dir: receiver dirs that accept
    off: [], pull: [],
    push: ['pull', 'both'],
    both: ['pull', 'both'],
  };
  for (const a of DIRS) {
    for (const b of DIRS) {
      const flows = D.allowsFlow(a, 'outbound') && D.allowsFlow(b, 'inbound');
      assert.equal(flows, expected[a].includes(b), `${a}→${b}`);
    }
  }
});

check('both = legacy behaviour (enabled:true on both sides flows both ways)', () => {
  const a = D.resolveDirection({ enabled: true });
  const b = D.resolveDirection({ enabled: true });
  assert.ok(D.allowsFlow(a, 'outbound') && D.allowsFlow(b, 'inbound'));
  assert.ok(D.allowsFlow(b, 'outbound') && D.allowsFlow(a, 'inbound'));
});

check('mirrorDirection: push↔pull, both/off unchanged', () => {
  assert.equal(D.mirrorDirection('push'), 'pull');
  assert.equal(D.mirrorDirection('pull'), 'push');
  assert.equal(D.mirrorDirection('both'), 'both');
  assert.equal(D.mirrorDirection('off'), 'off');
  // The mirrored receiver accepts exactly what the sender sends.
  for (const d of ['push', 'both']) {
    assert.ok(D.allowsFlow(D.mirrorDirection(d), 'inbound'), d);
  }
});

check('toReplicationConfig keeps enabled derived', () => {
  assert.deepEqual(D.toReplicationConfig('off'), { enabled: false, direction: 'off' });
  assert.deepEqual(D.toReplicationConfig('pull'), { enabled: true, direction: 'pull' });
});

check('parseDirectionBody: direction, legacy enabled, rejects garbage', () => {
  assert.equal(D.parseDirectionBody({ direction: 'pull' }), 'pull');
  assert.equal(D.parseDirectionBody({ enabled: true }), 'both');
  assert.equal(D.parseDirectionBody({ enabled: false }), 'off');
  assert.equal(D.parseDirectionBody({ direction: 'push', enabled: false }), 'push');
  assert.equal(D.parseDirectionBody({ direction: 'nope' }), null);
  assert.equal(D.parseDirectionBody({ enabled: 'yes' }), null);
  assert.equal(D.parseDirectionBody(null), null);
});

check('directionFilter: explicit set or legacy enabled fallback', () => {
  const f = D.directionFilter('inbound');
  assert.deepEqual(f.$or[0], { 'replicationConfig.direction': { $in: ['pull', 'both'] } });
  assert.deepEqual(f.$or[1], { 'replicationConfig.direction': { $exists: false }, 'replicationConfig.enabled': true });
});

// ── scope routing ─────────────────────────────────────────────
const P1 = new Types.ObjectId().toHexString();
const P2 = new Types.ObjectId().toHexString();
const C1 = new Types.ObjectId().toHexString();
const snap = (projects, customers) => ({
  projects: new Map(Object.entries(projects)),
  customers: new Map(Object.entries(customers)),
});

check('extractRefs: roots use their own id', () => {
  assert.deepEqual(S.extractRefs('projects', P1, { name: 'x' }), { collection: 'projects', projectId: P1, projectIds: null, customerId: null });
  assert.deepEqual(S.extractRefs('customers', C1, { name: 'x' }), { collection: 'customers', projectId: null, projectIds: null, customerId: C1 });
});
check('extractRefs: ObjectId and string refs, customer-scoped docs', () => {
  const r = S.extractRefs('todos', 'x', { projectId: new Types.ObjectId(P1) });
  assert.equal(r.projectId, P1);
  const c = S.extractRefs('todos', 'x', { customerId: new Types.ObjectId(C1) });
  assert.equal(c.projectId, null);
  assert.equal(c.customerId, C1);
  const l = S.extractRefs('customerprojectlinks', 'x', { projectId: P1, customerId: C1 });
  assert.equal(l.projectId, P1);
  assert.equal(l.customerId, C1);
});
check('extractRefs: research-topic nests its projects under scope', () => {
  const r = S.extractRefs('researchtopics', 'x', { scope: { projectIds: [new Types.ObjectId(P1), P2] } });
  assert.deepEqual(r.projectIds, [P1, P2]);
  assert.equal(r.projectId, null);
});
check('extractRefs: a missing doc yields no refs (delete without pre-image)', () => {
  assert.deepEqual(S.extractRefs('todos', 'x', null), { collection: 'todos', projectId: null, projectIds: null, customerId: null });
});

check('isRefsAllowed: project-bound follows the project direction', () => {
  const s = snap({ [P1]: 'push' }, {});
  assert.equal(S.isRefsAllowed({ collection: 'todos', projectId: P1 }, s, 'outbound'), true);
  assert.equal(S.isRefsAllowed({ collection: 'todos', projectId: P1 }, s, 'inbound'), false);
  assert.equal(S.isRefsAllowed({ collection: 'todos', projectId: P2 }, s, 'outbound'), false);
});
check('isRefsAllowed: multi-project = any project allows', () => {
  const s = snap({ [P2]: 'both' }, {});
  assert.equal(S.isRefsAllowed({ collection: 'researchtopics', projectId: null, projectIds: [P1, P2] }, s, 'inbound'), true);
  assert.equal(S.isRefsAllowed({ collection: 'researchtopics', projectId: null, projectIds: [P1] }, s, 'inbound'), false);
});
check('isRefsAllowed: customer-bound follows the customer direction', () => {
  const s = snap({}, { [C1]: 'pull' });
  assert.equal(S.isRefsAllowed({ collection: 'contacts', projectId: null, customerId: C1 }, s, 'inbound'), true);
  assert.equal(S.isRefsAllowed({ collection: 'contacts', projectId: null, customerId: C1 }, s, 'outbound'), false);
  assert.equal(S.isRefsAllowed({ collection: 'customers', projectId: null, customerId: C1 }, s, 'inbound'), true);
});
check('isRefsAllowed: project wins over customer for project-bound docs', () => {
  // A project todo that also names a customer flows by its project.
  const s = snap({}, { [C1]: 'both' });
  assert.equal(S.isRefsAllowed({ collection: 'todos', projectId: P1, customerId: C1 }, s, 'outbound'), false);
});
check('isRefsAllowed: link needs BOTH ends', () => {
  const link = { collection: 'customerprojectlinks', projectId: P1, customerId: C1 };
  assert.equal(S.isRefsAllowed(link, snap({ [P1]: 'both' }, { [C1]: 'both' }), 'outbound'), true);
  assert.equal(S.isRefsAllowed(link, snap({ [P1]: 'both' }, {}), 'outbound'), false);
  assert.equal(S.isRefsAllowed(link, snap({}, { [C1]: 'both' }), 'outbound'), false);
  assert.equal(S.isRefsAllowed(link, snap({ [P1]: 'push' }, { [C1]: 'pull' }), 'outbound'), false);
  assert.equal(S.isRefsAllowed({ ...link, customerId: null }, snap({ [P1]: 'both' }, { [C1]: 'both' }), 'outbound'), false);
});
check('isRefsAllowed: global documents never flow', () => {
  const s = snap({ [P1]: 'both' }, { [C1]: 'both' });
  assert.equal(S.isRefsAllowed({ collection: 'harnesses', projectId: null, customerId: null }, s, 'outbound'), false);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
