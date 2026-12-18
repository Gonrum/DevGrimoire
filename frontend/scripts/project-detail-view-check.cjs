#!/usr/bin/env node
/**
 * Detail-page sidebar "more" split and overview open-todo selection.
 * Compiles the import-free `src/lib/project-detail-view.ts` to CommonJS
 * (pattern: placeholder-view-check.cjs) and asserts its decisions.
 */
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dg-project-detail-view-'));
try {
  execFileSync('npx', ['tsc', 'src/lib/project-detail-view.ts', '--outDir', outDir, '--module', 'commonjs', '--target', 'ES2020', '--skipLibCheck'],
    { cwd: root, stdio: 'pipe' });
} catch (err) {
  console.error('tsc compilation failed:');
  console.error(err.stdout ? err.stdout.toString() : err.message);
  process.exit(1);
}
const { CUSTOMER_MORE_TABS, splitMore, moreOpen, showCount, pickOpenTodos, effectiveMoreKeys, splitGroups } = require(path.join(outDir, 'project-detail-view.js'));

// Static "more" keys as a fixture for the generic helpers (the project page no
// longer uses a "more" section; its areas are checked by project-areas-check).
const STATIC_MORE = ['http-requests', 'ssh', 'kube', 'recurring-tasks', 'workflows', 'commits', 'logs'];

let failures = 0;
function check(label, fn) {
  try { fn(); console.log(`✓ ${label}`); } catch (err) {
    failures += 1;
    console.error(`✗ ${label}\n    ${err && err.stack ? err.stack : err}`);
  }
}

check('customer more-tab list holds exactly the agreed keys', () => {
  assert.deepEqual([...CUSTOMER_MORE_TABS].sort(), ['automation', 'kube', 'ssh']);
});

check('splitMore keeps order and separates more-tabs', () => {
  const r = splitMore([{ key: 'soul' }, { key: 'logs' }, { key: 'workspaces' }, { key: 'ssh' }], STATIC_MORE);
  assert.deepEqual(r.main.map((i) => i.key), ['soul', 'workspaces']);
  assert.deepEqual(r.more.map((i) => i.key), ['logs', 'ssh']);
});

check('moreOpen: stored, active inside, or searching', () => {
  const m = STATIC_MORE;
  assert.equal(moreOpen(false, 'logs', false, m), true);
  assert.equal(moreOpen(false, 'soul', false, m), false);
  assert.equal(moreOpen(false, 'soul', true, m), true);
  assert.equal(moreOpen(true, 'soul', false, m), true);
  // customer keys differ: `workflows` is a main tab there
  assert.equal(moreOpen(false, 'workflows', false, CUSTOMER_MORE_TABS), false);
  assert.equal(moreOpen(false, 'automation', false, CUSTOMER_MORE_TABS), true);
});

check('effectiveMoreKeys: known zero moves, unknown stays, static stays, pinned stays', () => {
  const keys = effectiveMoreKeys([
    { key: 'knowledge', count: 0 },
    { key: 'graph' },
    { key: 'ssh', count: undefined },
    { key: 'logs', count: 5 },
    { key: 'todos', count: 0, pinned: true },
    { key: 'snippets', count: 2 },
  ], STATIC_MORE);
  assert.ok(keys.includes('knowledge'));
  assert.ok(!keys.includes('graph'));
  assert.ok(!keys.includes('todos'));
  assert.ok(!keys.includes('snippets'));
  // static keys stay under "more" even with content (or unknown count)
  assert.ok(keys.includes('logs'));
  assert.ok(keys.includes('ssh'));
  // no duplicates when a static key is also empty
  assert.equal(effectiveMoreKeys([{ key: 'logs', count: 0 }], ['logs']).length, 1);
});

check('moreOpen uses the effective set: active empty tab forces "more" open', () => {
  const keys = effectiveMoreKeys([{ key: 'knowledge', count: 0 }], STATIC_MORE);
  assert.equal(moreOpen(false, 'knowledge', false, keys), true);
  assert.equal(moreOpen(false, 'knowledge', false, STATIC_MORE), false);
});

check('splitGroups drops groups without main items and keeps order', () => {
  const groups = [
    { label: 'core', items: [{ key: 'overview' }, { key: 'sessions', count: 0 }] },
    { label: 'catalog', items: [{ key: 'features', count: 0 }, { key: 'schemas', count: 0 }] },
    { label: 'system', items: [{ key: 'soul', count: 1 }, { key: 'logs', count: 3 }] },
  ];
  const keys = effectiveMoreKeys(groups.flatMap((g) => g.items), STATIC_MORE);
  const r = splitGroups(groups, keys);
  assert.deepEqual(r.groups.map((g) => g.label), ['core', 'system']);
  assert.deepEqual(r.groups[0].items.map((i) => i.key), ['overview']);
  assert.deepEqual(r.more.map((i) => i.key), ['sessions', 'features', 'schemas', 'logs']);
});

check('showCount only for positive numbers', () => {
  assert.equal(showCount(0), false);
  assert.equal(showCount(undefined), false);
  assert.equal(showCount(3), true);
});

const todo = (n, status, priority, updatedAt, archived = false) => ({ n, status, priority, updatedAt, archived });

check('pickOpenTodos limits and counts the rest', () => {
  const todos = [];
  for (let i = 0; i < 10; i += 1) todos.push(todo(i, 'open', 'medium', `2026-01-${String(i + 1).padStart(2, '0')}`));
  todos.push(todo(98, 'done', 'critical', '2026-02-01'));
  todos.push(todo(99, 'done', 'critical', '2026-02-01'));
  const r = pickOpenTodos(todos, 8);
  assert.equal(r.shown.length, 8);
  assert.equal(r.rest, 2);
});

check('pickOpenTodos excludes done and archived', () => {
  const r = pickOpenTodos([
    todo(1, 'done', 'high', '2026-01-01'),
    todo(2, 'open', 'high', '2026-01-01', true),
    todo(3, 'review', 'low', '2026-01-01'),
  ], 8);
  assert.deepEqual(r.shown.map((t) => t.n), [3]);
  assert.equal(r.rest, 0);
});

check('pickOpenTodos sorts by priority, then newest first', () => {
  const r = pickOpenTodos([
    todo(1, 'open', 'low', '2026-03-01'),
    todo(2, 'open', 'critical', '2026-01-01'),
    todo(3, 'in_progress', 'high', '2026-01-01'),
    todo(4, 'open', 'high', '2026-02-01'),
  ], 8);
  assert.deepEqual(r.shown.map((t) => t.n), [2, 4, 3, 1]);
});

fs.rmSync(outDir, { recursive: true, force: true });
if (failures > 0) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nproject-detail-view: all checks passed');
