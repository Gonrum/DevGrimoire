#!/usr/bin/env node
/** Arkanum navigation logic (T-563): section matching, canvas detection, entry path. */
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dg-arkanum-'));
try {
  execFileSync('npx', ['tsc', 'src/lib/arkanum.ts', '--outDir', outDir, '--module', 'commonjs', '--target', 'ES2020', '--skipLibCheck'],
    { cwd: root, stdio: 'pipe' });
} catch (err) {
  console.error('tsc compilation failed:');
  console.error(err.stdout ? err.stdout.toString() : err.message);
  process.exit(1);
}

const store = new Map();
let storageThrows = false;
globalThis.localStorage = {
  getItem: (k) => { if (storageThrows) throw new Error('denied'); return store.has(k) ? store.get(k) : null; },
  setItem: (k, v) => { if (storageThrows) throw new Error('denied'); store.set(k, String(v)); },
};
const ark = require(path.join(outDir, 'arkanum.js'));

let failures = 0;
function check(label, fn) {
  try { fn(); console.log(`✓ ${label}`); } catch (err) {
    failures += 1;
    console.error(`✗ ${label}\n    ${err && err.stack ? err.stack : err}`);
  }
}

check('arkanumSectionFor matches roots and sub-pages', () => {
  assert.equal(ark.arkanumSectionFor('/recurring-tasks'), 'recurring');
  assert.equal(ark.arkanumSectionFor('/recurring-tasks/new'), 'recurring');
  assert.equal(ark.arkanumSectionFor('/workflows/abc'), 'workflows');
  assert.equal(ark.arkanumSectionFor('/research/topics/1'), 'research');
  assert.equal(ark.arkanumSectionFor('/stacks'), 'stacks');
});

check('arkanumSectionFor ignores look-alikes and other pages', () => {
  assert.equal(ark.arkanumSectionFor('/'), null);
  assert.equal(ark.arkanumSectionFor('/researcher'), null);
  assert.equal(ark.arkanumSectionFor('/projects/1/recurring-tasks/new'), null);
  assert.equal(ark.arkanumSectionFor('/settings'), null);
});

check('isArkanumCanvas only for the workflow editor', () => {
  assert.equal(ark.isArkanumCanvas('/workflows/abc'), true);
  assert.equal(ark.isArkanumCanvas('/workflows'), false);
  assert.equal(ark.isArkanumCanvas('/workflows/abc/runs'), false);
  assert.equal(ark.isArkanumCanvas('/research/abc'), false);
});

check('arkanumEntryPath: first section, then the last one used', () => {
  store.clear();
  assert.equal(ark.arkanumEntryPath(), '/recurring-tasks');
  ark.rememberArkanumSection('research');
  assert.equal(ark.arkanumEntryPath(), '/research');
  store.set('dg.arkanum.last', 'bogus');
  assert.equal(ark.arkanumEntryPath(), '/recurring-tasks', 'unknown stored value falls back');
});

check('storage errors do not throw', () => {
  storageThrows = true;
  try {
    assert.equal(ark.arkanumEntryPath(), '/recurring-tasks');
    ark.rememberArkanumSection('stacks');
  } finally { storageThrows = false; }
});

fs.rmSync(outDir, { recursive: true, force: true });
if (failures) { console.error(`\n${failures} check(s) failed`); process.exit(1); }
console.log('\nall arkanum checks passed');
