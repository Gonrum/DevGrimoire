#!/usr/bin/env node
/*
 * T-549: MCP tool descriptions name the UI terms of the German frontend.
 * Loads from dist/ (run `npm run build` first) and reads
 * frontend/src/locales/de.json as the source of truth for the terms.
 */
const path = require('node:path');
const fs = require('node:fs');
const assert = require('node:assert/strict');

function loadCompiled(rel) {
  const abs = path.resolve(__dirname, '..', 'dist', rel);
  try { return require(abs); } catch (err) {
    console.error(`Failed to load ${abs}. Run \`npm run build\` first.`);
    console.error(err.message);
    process.exit(2);
  }
}

const { UI_TERMS, uiTermsFor, uiTermSuffix, withUiTerms } = loadCompiled('mcp-ui-terms.js');
const { getToolCatalog } = loadCompiled('mcp-tools.js');

const localePath = path.resolve(__dirname, '..', '..', 'frontend', 'src', 'locales', 'de.json');
const de = JSON.parse(fs.readFileSync(localePath, 'utf8'));
const lookup = (key) => key.split('.').reduce((node, part) => (node && typeof node === 'object' ? node[part] : undefined), de);

let failures = 0, total = 0;
function check(label, fn) {
  total += 1;
  try { fn(); console.log(`✓ ${label}`); }
  catch (err) { failures += 1; console.error(`✗ ${label}\n    ${err && err.message ? err.message : err}`); }
}

const catalog = getToolCatalog();
const names = catalog.map((t) => t.name);

check('every term matches its i18n key in de.json exactly', () => {
  const wrong = [];
  for (const entry of UI_TERMS) {
    for (const t of entry.terms) {
      const actual = lookup(t.i18nKey);
      if (actual !== t.term) wrong.push(`${entry.prefix}: ${t.i18nKey} = ${JSON.stringify(actual)}, expected ${JSON.stringify(t.term)}`);
      if (t.display !== undefined) assert.ok(t.term.includes(t.display), `${t.i18nKey}: display "${t.display}" not in "${t.term}"`);
    }
  }
  assert.deepEqual(wrong, []);
});

check('prefixes are unique and each one matches at least one tool', () => {
  const prefixes = UI_TERMS.map((e) => e.prefix);
  assert.equal(new Set(prefixes).size, prefixes.length, 'duplicate prefix');
  const dead = prefixes.filter((p) => !names.some((n) => n.startsWith(`${p}_`)));
  assert.deepEqual(dead, []);
});

check('every workspace_* tool description names "Werkstatt"', () => {
  const ws = catalog.filter((t) => t.name.startsWith('workspace_'));
  assert.ok(ws.length >= 10, `only ${ws.length} workspace tools`);
  const missing = ws.filter((t) => !t.description.includes('„Werkstatt“')).map((t) => t.name);
  assert.deepEqual(missing, []);
});

check('longest prefix wins; a word boundary is required', () => {
  assert.equal(uiTermsFor('knowledge_graph_link').prefix, 'knowledge_graph');
  assert.equal(uiTermsFor('knowledge_save').prefix, 'knowledge');
  assert.equal(uiTermsFor('research_topic_run').prefix, 'research_topic');
  assert.equal(uiTermsFor('customer_project_link').prefix, 'customer_project');
  assert.equal(uiTermsFor('customer_create'), undefined);
  // "log" must not catch "login_*" style names, only "log_*".
  assert.equal(uiTermsFor('logout_now'), undefined);
  assert.equal(uiTermsFor('workspace'), undefined, 'a bare prefix is no tool name');
});

check('the suffix is appended once, after the original text', () => {
  const [once] = withUiTerms([{ name: 'todo_list', description: 'List todos.  ' }]);
  assert.equal(once.description, `List todos. ${uiTermSuffix('todo_list')}`);
  assert.match(once.description, /„Quests“, „Kunden-Quests“ \(Kunde\)/);
  const untouched = { name: 'chat_list', description: 'x' };
  assert.equal(withUiTerms([untouched])[0], untouched);
  for (const t of catalog) {
    assert.ok(t.description.split('UI-Begriff:').length <= 2, `${t.name}: suffix twice`);
  }
});

check('ambiguous terms carry their note (Artefakte, Rituale)', () => {
  assert.match(uiTermSuffix('milestone_get'), /„Artefakte“.*research_artifact/);
  assert.match(uiTermSuffix('session_save'), /„Rituale“ \(Projekt\).*workflow_/);
});

console.log(`\n${total - failures}/${total} checks passed`);
process.exit(failures ? 1 : 0);
