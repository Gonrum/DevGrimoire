#!/usr/bin/env node
/** Pure logic of chat places and entity links; compiles the import-free lib files with tsc. */
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dg-chat-links-'));
try {
  execFileSync('npx', ['tsc', 'src/lib/chat-place.ts', 'src/lib/entity-links.ts', 'src/lib/repeated-question.ts', '--outDir', outDir, '--module', 'commonjs', '--target', 'ES2020', '--skipLibCheck'],
    { cwd: root, stdio: 'pipe' });
} catch (err) {
  console.error('tsc compilation failed:');
  console.error(err.stdout ? err.stdout.toString() : err.message);
  process.exit(1);
}
const place = require(path.join(outDir, 'chat-place.js'));
const links = require(path.join(outDir, 'entity-links.js'));
const repeated = require(path.join(outDir, 'repeated-question.js'));

let failures = 0;
function check(label, fn) {
  try { fn(); console.log(`✓ ${label}`); } catch (err) {
    failures += 1;
    console.error(`✗ ${label}\n    ${err && err.stack ? err.stack : err}`);
  }
}
const P = '69c12580c01a0739c142f1c0';
const C = '69c12580c01a0739c142f1c1';
const ID = '69c12580c01a0739c142f1c2';

check('repeatsUnansweredQuestion (T-559)', () => {
  const q = (content, extra = {}) => ({ role: 'user', content, ...extra });
  const r = repeated.repeatsUnansweredQuestion;
  assert.equal(r([q('a')], q('a')), true, 'resend of an unanswered question');
  assert.equal(r([q('a'), { role: 'assistant', content: 'x' }], q('a')), false, 'answered: a new question');
  assert.equal(r([q('a')], q('b')), false);
  assert.equal(r([], q('a')), false);
  assert.equal(r([q('a', { attachments: [{ attachmentId: '1' }] })], q('a', { attachments: [{ attachmentId: '1' }] })), true);
  assert.equal(r([q('a', { attachments: [{ attachmentId: '1' }] })], q('a')), false, 'attachments differ');
  assert.equal(r([q('a', { place: { projectId: P } })], q('a', { place: { projectId: C } })), false, 'place differs');
  const sel = { kind: 'selection', path: 'a.js', startLine: 1, endLine: 2, text: 'x' };
  assert.equal(r([q('a', { codeRefs: [sel] })], q('a', { codeRefs: [{ ...sel }] })), true, 'IDE: same code refs');
  assert.equal(r([q('a', { codeRefs: [sel] })], q('a', { codeRefs: [{ ...sel, endLine: 3 }] })), false);
});

check('placeFromLocation', () => {
  assert.deepEqual(place.placeFromLocation(`/projects/${P}`, '?tab=todos'), { projectId: P, page: 'todos' });
  assert.deepEqual(place.placeFromLocation(`/projects/${P}/todos/${ID}`, ''), { projectId: P });
  assert.deepEqual(place.placeFromLocation(`/customers/${C}`, '?tab=knowledge'), { customerId: C, page: 'knowledge' });
  assert.deepEqual(place.placeFromLocation('/settings', ''), {});
  assert.deepEqual(place.placeFromLocation('/projects/abc', ''), {});
  assert.deepEqual(place.placeFromLocation('/projects/new', ''), {});
});

check('parseOpenLink', () => {
  assert.deepEqual(links.parseOpenLink(`/open/todo/${ID}`), { entity: 'todo', id: ID });
  assert.deepEqual(links.parseOpenLink(`/open/research/${ID}`), { entity: 'research', id: ID });
  assert.equal(links.parseOpenLink('/open/todo/x'), null);
  assert.equal(links.parseOpenLink('/projects/x'), null);
  assert.equal(links.parseOpenLink(`https://evil/open/todo/${ID}`), null);
  assert.equal(links.parseOpenLink(`/open/user/${ID}`), null);
  assert.equal(links.parseOpenLink(`/open/todo/${ID}/x`), null);
  assert.equal(links.parseOpenLink(`/open/todo/${ID}?a=1`), null);
});

check('routeForEntity', () => {
  assert.equal(links.routeForEntity('todo', { id: ID, projectId: P }), `/projects/${P}/todos/${ID}`);
  assert.equal(links.routeForEntity('todo', { id: ID, customerId: C }), `/customers/${C}/todos/${ID}`);
  assert.equal(links.routeForEntity('todo', { id: ID }), null);
  assert.equal(links.routeForEntity('knowledge', { id: ID, projectId: P }), `/projects/${P}?tab=knowledge&id=${ID}`);
  assert.equal(links.routeForEntity('knowledge', { id: ID, customerId: C }), `/customers/${C}?tab=knowledge&id=${ID}`);
  assert.equal(links.routeForEntity('knowledge', { id: ID }), null);
  assert.equal(links.routeForEntity('manual', { id: ID, projectId: P }), `/projects/${P}?tab=manual`);
  assert.equal(links.routeForEntity('snippet', { id: ID, projectId: P }), `/projects/${P}?tab=snippets`);
  assert.equal(links.routeForEntity('attachment', { id: ID, projectId: P }), `/projects/${P}?tab=files`);
  assert.equal(links.routeForEntity('research', { id: ID }), `/research/${ID}`);
  assert.equal(links.routeForEntity('bogus', { id: ID, projectId: P }), null);
});

check('resolveOpenTarget', () => {
  assert.equal(links.resolveOpenTarget('todo', { _id: ID, projectId: P }), `/projects/${P}/todos/${ID}`);
  assert.equal(links.resolveOpenTarget('todo', null), null);
  assert.equal(links.resolveOpenTarget('knowledge', { _id: ID, projectId: null }), null);
});

fs.rmSync(outDir, { recursive: true, force: true });
if (failures > 0) { console.error(`\n${failures} check(s) failed`); process.exit(1); }
console.log('\nall chat-links checks passed');
