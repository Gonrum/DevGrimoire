#!/usr/bin/env node
/**
 * Project detail page: area model (sidebar areas grouping the flat tab set).
 * Compiles the import-free `src/lib/project-areas.ts` to CommonJS
 * (pattern: project-detail-view-check.cjs) and asserts its decisions.
 */
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dg-project-areas-'));
try {
  execFileSync('npx', ['tsc', 'src/lib/project-areas.ts', '--outDir', outDir, '--module', 'commonjs', '--target', 'ES2020', '--skipLibCheck'],
    { cwd: root, stdio: 'pipe' });
} catch (err) {
  console.error('tsc compilation failed:');
  console.error(err.stdout ? err.stdout.toString() : err.message);
  process.exit(1);
}
const { PROJECT_AREAS, RELOCATED_TABS, areaOfTab, isGroupArea, areaTabs, resolveAreaTarget, effectiveTab, searchTabs } =
  require(path.join(outDir, 'project-areas.js'));

let failures = 0;
function check(label, fn) {
  try { fn(); console.log(`✓ ${label}`); } catch (err) {
    failures += 1;
    console.error(`✗ ${label}\n    ${err && err.stack ? err.stack : err}`);
  }
}

const ALL = PROJECT_AREAS.flatMap((a) => [...a.tabs]);
const ALL_WITHOUT_FILES = ALL.filter((t) => t !== 'files');

check('areas are the nine agreed keys in sidebar order', () => {
  assert.deepEqual(PROJECT_AREAS.map((a) => a.key),
    ['overview', 'todos', 'milestones', 'oracle', 'library', 'inventory', 'chamber', 'annals', 'soul']);
});

check('area tabs: 29 unique entries, access relocated', () => {
  assert.equal(ALL.length, 29);
  assert.equal(new Set(ALL).size, 29);
  assert.ok(!ALL.includes('access'));
  assert.deepEqual([...RELOCATED_TABS], ['access']);
});

check('area tabs plus relocated tabs equal the Tab union', () => {
  const src = fs.readFileSync(path.join(root, 'src/components/projects/tabs.ts'), 'utf8');
  const block = src.slice(src.indexOf('TAB_ICON'));
  const body = block.slice(block.indexOf('{'), block.indexOf('};'));
  const keys = [...body.matchAll(/^\s*(?:'([^']+)'|([A-Za-z_]+))\s*:/gm)].map((m) => m[1] || m[2]);
  assert.ok(keys.length > 20);
  assert.deepEqual([...new Set([...ALL, ...RELOCATED_TABS])].sort(), [...new Set(keys)].sort());
});

check('areaOfTab', () => {
  assert.equal(areaOfTab('secrets'), 'chamber');
  assert.equal(areaOfTab('changelog'), 'inventory');
  assert.equal(areaOfTab('access'), null);
  assert.equal(areaOfTab('nope'), null);
});

check('isGroupArea', () => {
  assert.equal(isGroupArea('library'), true);
  assert.equal(isGroupArea('soul'), false);
});

check('areaTabs filters unavailable and keeps order', () => {
  const r = areaTabs('library', ALL_WITHOUT_FILES);
  assert.ok(!r.includes('files'));
  assert.deepEqual(r, ['knowledge', 'manual', 'research', 'snippets', 'docs-health', 'graph']);
});

check('resolveAreaTarget', () => {
  assert.equal(resolveAreaTarget('chamber', 'secrets', ALL), 'secrets');
  assert.equal(resolveAreaTarget('chamber', 'knowledge', ALL), 'workspaces');
  assert.equal(resolveAreaTarget('chamber', 'garbage', ALL), 'workspaces');
  assert.equal(resolveAreaTarget('chamber', null, ALL), 'workspaces');
  assert.equal(resolveAreaTarget('library', 'files', ALL_WITHOUT_FILES), 'knowledge');
});

check('effectiveTab', () => {
  assert.equal(effectiveTab('files', ALL_WITHOUT_FILES), 'knowledge');
  assert.equal(effectiveTab('secrets', ALL), 'secrets');
  assert.equal(effectiveTab('access', ALL), 'overview');
  assert.equal(effectiveTab('nope', ALL), 'overview');
});

check('searchTabs', () => {
  const labels = { secrets: 'Siegel', knowledge: 'Wissen', graph: 'Wissensgraph', todos: 'Quests' };
  assert.deepEqual(searchTabs('sieg', labels, ALL), [{ tab: 'secrets', area: 'chamber' }]);
  assert.deepEqual(searchTabs('WISSEN', labels, ALL), [{ tab: 'knowledge', area: 'library' }, { tab: 'graph', area: 'library' }]);
  assert.deepEqual(searchTabs('quests', labels, ALL), []);
  assert.deepEqual(searchTabs('  ', labels, ALL), []);
  assert.deepEqual(searchTabs('sieg', labels, ALL.filter((t) => t !== 'secrets')), []);
});

// The label/description maps in areas.ts hold i18n keys as plain strings,
// which the static t('…') key check cannot see — guard them here.
check('i18n keys in components/projects/areas.ts exist in de and en', () => {
  const areasSrc = fs.readFileSync(path.join(root, 'src', 'components', 'projects', 'areas.ts'), 'utf8');
  const MIN_KEYS = { TAB_LABEL_KEY: 30, TAB_DESC_KEY: 28, AREA_LABEL_KEY: 9 };
  const keys = [];
  for (const [name, min] of Object.entries(MIN_KEYS)) {
    const m = areasSrc.match(new RegExp(`export const ${name}\\b[^=]*=\\s*\\{([\\s\\S]*?)\\n\\};`));
    assert.ok(m, `map ${name} not found in areas.ts`);
    const found = [...m[1].matchAll(/:\s*'([A-Za-z]+(?:\.[A-Za-z]+)+)'/g)].map((x) => x[1]);
    assert.ok(found.length >= min, `${name}: extracted only ${found.length} keys, expected at least ${min}`);
    keys.push(...found);
  }
  const lookup = (obj, key) => key.split('.').reduce((n, part) => (n && typeof n === 'object' ? n[part] : undefined), obj);
  for (const lang of ['de', 'en']) {
    const locale = JSON.parse(fs.readFileSync(path.join(root, 'src', 'locales', `${lang}.json`), 'utf8'));
    const missing = keys.filter((k) => typeof lookup(locale, k) !== 'string');
    assert.deepEqual(missing, [], `${lang}.json misses keys`);
  }
});

fs.rmSync(outDir, { recursive: true, force: true });
if (failures > 0) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nproject-areas: all checks passed');
