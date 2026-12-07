'use strict';
// Pure-unit checks for the sync cursor/partition helpers. Loads compiled dist/.
// Run: npm run check:replication-sync-cursor  (after `npm run build`)
const assert = require('node:assert/strict');
const {
  selectSendSet,
  advanceOutbound,
  advanceInbound,
  entryProjectIds,
  isEntryOptedIn,
} = require('../dist/replication/replication-sync-cursor.helpers');

/** selectSendSet takes a predicate since M-41; the project-set form is the old opt-in. */
const optIn = (set) => (e) => isEntryOptedIn(e, set);

let passed = 0;
let failed = 0;
function check(label, fn) {
  try { fn(); passed++; console.log(`  ok  ${label}`); }
  catch (e) { failed++; console.error(`  FAIL ${label}\n       ${e.message}`); }
}

const SELF = 'self-id';
const PEER = 'peer-id';
function entry(seq, origin, projectId) {
  return { seq, eventId: `e${seq}`, op: 'upsert', collection: 'todos',
    documentId: `d${seq}`, projectId, document: {}, updatedAtMs: seq, deletedAtMs: null,
    originInstanceId: origin };
}
function multiEntry(seq, origin, projectIds) {
  return { ...entry(seq, origin, null), projectIds };
}

// selectSendSet: keep only self-origin AND opted-in
check('selectSendSet keeps self-origin opted-in', () => {
  const en = new Set(['p1']);
  const out = selectSendSet([
    entry(1, SELF, 'p1'),   // keep
    entry(2, PEER, 'p1'),   // drop: peer origin
    entry(3, SELF, 'p2'),   // drop: not opted-in
    entry(4, SELF, null),   // drop: no projectId
    entry(5, SELF, 'p1'),   // keep
  ], SELF, optIn(en));
  assert.deepEqual(out.map((e) => e.seq), [1, 5]);
});
check('selectSendSet empty when no self-origin opted-in', () => {
  const out = selectSendSet([entry(1, PEER, 'p1'), entry(2, SELF, 'p2')], SELF, optIn(new Set(['p1'])));
  assert.deepEqual(out, []);
});
check('selectSendSet excludes deadlettered eventIds', () => {
  const en = new Set(['p1']);
  const out = selectSendSet([
    entry(1, SELF, 'p1'),
    entry(2, SELF, 'p1'),
  ], SELF, optIn(en), new Set(['e1']));  // e1 = entry(1)'s eventId
  assert.deepEqual(out.map((e) => e.seq), [2]);
});

// advanceOutbound
check('advanceOutbound pure-skip window jumps to windowMax (no send)', () => {
  assert.equal(advanceOutbound(50, null, 0, 10), 50);
});
check('advanceOutbound all sent handled jumps past trailing skips', () => {
  // window max 50, last sent 45, receiver acked 45 → cursor 50
  assert.equal(advanceOutbound(50, 45, 45, 10), 50);
});
check('advanceOutbound poison frontier stops at appliedThrough', () => {
  // sent up to 45, receiver only acked 30 → cursor 30 (not 50)
  assert.equal(advanceOutbound(50, 45, 30, 10), 30);
});
check('advanceOutbound never moves below current cursor', () => {
  // receiver acked nothing (0) below current 40 → stay at 40
  assert.equal(advanceOutbound(50, 45, 0, 40), 40);
});

// advanceInbound
check('advanceInbound all handled jumps to nextSince (incl server skips)', () => {
  const r = [{ seq: 11, handled: true }, { seq: 12, handled: true }];
  assert.equal(advanceInbound(r, 20, 10), 20);
});
check('advanceInbound empty page jumps to nextSince', () => {
  assert.equal(advanceInbound([], 20, 10), 20);
});
check('advanceInbound poison stops at last handled seq', () => {
  const r = [{ seq: 11, handled: true }, { seq: 12, handled: false }, { seq: 13, handled: true }];
  assert.equal(advanceInbound(r, 20, 10), 11);
});
check('advanceInbound first entry poison keeps current cursor', () => {
  const r = [{ seq: 11, handled: false }, { seq: 12, handled: true }];
  assert.equal(advanceInbound(r, 20, 10), 10);
});
check('advanceInbound never moves below current cursor', () => {
  assert.equal(advanceInbound([{ seq: 5, handled: true }], 6, 40), 40);
});

check('entryProjectIds: single projectId → [pid]', () => {
  assert.deepEqual(entryProjectIds({ projectId: 'p1', projectIds: null }), ['p1']);
});
check('entryProjectIds: multi projectIds → the array', () => {
  assert.deepEqual(entryProjectIds({ projectId: null, projectIds: ['p1', 'p2'] }), ['p1', 'p2']);
});
check('entryProjectIds: neither → []', () => {
  assert.deepEqual(entryProjectIds({ projectId: null, projectIds: null }), []);
});
check('isEntryOptedIn: single enabled', () => {
  assert.equal(isEntryOptedIn({ projectId: 'p1', projectIds: null }, new Set(['p1'])), true);
});
check('isEntryOptedIn: single not enabled', () => {
  assert.equal(isEntryOptedIn({ projectId: 'p2', projectIds: null }, new Set(['p1'])), false);
});
check('isEntryOptedIn: multi, ANY enabled → true', () => {
  assert.equal(isEntryOptedIn({ projectId: null, projectIds: ['p2', 'p1'] }, new Set(['p1'])), true);
});
check('isEntryOptedIn: multi, none enabled → false', () => {
  assert.equal(isEntryOptedIn({ projectId: null, projectIds: ['p2', 'p3'] }, new Set(['p1'])), false);
});
check('isEntryOptedIn: empty → false', () => {
  assert.equal(isEntryOptedIn({ projectId: null, projectIds: [] }, new Set(['p1'])), false);
});
check('selectSendSet: multi-project entry opted-in via one enabled project', () => {
  const out = selectSendSet([multiEntry(1, SELF, ['pX', 'p1'])], SELF, optIn(new Set(['p1'])));
  assert.deepEqual(out.map((e) => e.seq), [1]);
});
check('selectSendSet: multi-project entry with no enabled project is dropped', () => {
  const out = selectSendSet([multiEntry(1, SELF, ['pX'])], SELF, optIn(new Set(['p1'])));
  assert.deepEqual(out, []);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
