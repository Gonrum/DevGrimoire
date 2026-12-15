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
  execFileSync('npx', ['tsc', 'src/lib/chat-place.ts', 'src/lib/entity-links.ts', '--outDir', outDir, '--module', 'commonjs', '--target', 'ES2020', '--skipLibCheck'],
    { cwd: root, stdio: 'pipe' });
} catch (err) {
  console.error('tsc compilation failed:');
  console.error(err.stdout ? err.stdout.toString() : err.message);
  process.exit(1);
}
const place = require(path.join(outDir, 'chat-place.js'));
const links = require(path.join(outDir, 'entity-links.js'));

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
