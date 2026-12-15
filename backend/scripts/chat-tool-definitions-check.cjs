#!/usr/bin/env node
/*
 * Regressions-Check: kein Tool wird dem LLM ohne Definition angeboten.
 *
 * Hintergrund (gefunden in M-52 / T-457): alle 15 `customer_*`/`contact_*`-Tools
 * standen in `TOOL_GROUPS` — und damit in `ALL_TOOL_NAMES` —, hatten aber keinen
 * Eintrag in `TOOL_DEFINITIONS`. `getToolsForLlm()` baute daraus
 * `{ type: 'function', function: undefined }`. Sechs davon stehen in
 * `DEFAULT_TOOLS_ALLOWLIST`, und der Anthropic-Adapter in
 * `balancer/llm-client.service.ts` liest `t.function.name` — jeder tool-fähige
 * Chat mit der Default-Allowlist lief damit in einen TypeError.
 *
 * Der Typ hat das verdeckt: `Record<string, ToolDefinition>` verspricht eine
 * totale Index-Signatur, und `tsconfig.json` setzt kein
 * `noUncheckedIndexedAccess`. Deshalb dieser Check statt Vertrauen auf tsc.
 *
 * Lädt aus dist/ — vorher bauen. Läuft über `npm run check:chat-tool-definitions`.
 */
const assert = require('node:assert');
const m = require('../dist/chat/chat-tools');

const { ALL_TOOL_NAMES, TOOL_DEFINITIONS, ChatToolsService, TOOL_GROUPS } = m;
const TOOL_GROUPS_CUSTOMER_WRITE = TOOL_GROUPS.customer_write;
const WORKSPACE_AGENT_TOOLS_SET = new Set(TOOL_GROUPS.workspace_agent ?? []);
assert.ok(Array.isArray(ALL_TOOL_NAMES) && ALL_TOOL_NAMES.length > 0, 'ALL_TOOL_NAMES leer');
assert.ok(TOOL_DEFINITIONS && typeof TOOL_DEFINITIONS === 'object', 'TOOL_DEFINITIONS fehlt');

// --- 1) getToolsForLlm liefert niemals ein Tool ohne Definition -------------
// Die Methode braucht keinen Service-State, deshalb genügt der Prototyp.
const getToolsForLlm = ChatToolsService.prototype.getToolsForLlm;
assert.strictEqual(typeof getToolsForLlm, 'function', 'getToolsForLlm fehlt');

const fakeThis = { logger: { warn() {} } };
const offered = getToolsForLlm.call(fakeThis, ALL_TOOL_NAMES);

const broken = offered.filter((t) => !t.function || typeof t.function.name !== 'string');
assert.deepStrictEqual(
  broken,
  [],
  `getToolsForLlm hat ${broken.length} Tools ohne Definition ausgeliefert — der Anthropic-Adapter liest t.function.name und würde werfen`,
);

// --- 2) Die Anthropic-Übersetzung läuft ohne Wurf durch --------------------
// Exakt die Abbildung aus balancer/llm-client.service.ts.
const anthropicTools = offered.map((t) => ({
  name: t.function.name,
  description: t.function.description,
  input_schema: t.function.parameters,
}));
assert.ok(
  anthropicTools.every((t) => typeof t.name === 'string' && t.name.length > 0),
  'Anthropic-Mapping ergibt Tools ohne Namen',
);

// --- 3) Der Kunden-Kontext aus DEFAULT_TOOLS_ALLOWLIST ist angeboten -------
// Diese sechs haben funktionierende dispatch()-Cases und stehen bewusst in der
// Default-Allowlist; genau ihnen fehlten die Definitionen.
const CUSTOMER_CONTEXT_READ = [
  'customer_list',
  'customer_get',
  'contact_list',
  'contact_get',
  'customer_project_list',
  'project_customer_links',
];
const offeredNames = new Set(offered.map((t) => t.function.name));
for (const name of CUSTOMER_CONTEXT_READ) {
  assert.ok(TOOL_DEFINITIONS[name], `TOOL_DEFINITIONS fehlt ${name}`);
  assert.ok(offeredNames.has(name), `getToolsForLlm bietet ${name} nicht an`);
}

// --- 3b) project_list (T-533): offered, in project_read, read access ---------
assert.ok(TOOL_DEFINITIONS.project_list, 'TOOL_DEFINITIONS fehlt project_list');
assert.ok(offeredNames.has('project_list'), 'getToolsForLlm bietet project_list nicht an');
assert.ok(TOOL_GROUPS.project_read.includes('project_list'), 'project_list nicht in project_read');
assert.strictEqual(require('../dist/common/permission-gate').toolAccessClass('project_list'), 'read', 'project_list ist kein Lese-Tool');

// --- 4) Definition und Schlüssel müssen denselben Namen tragen -------------
// Ein Copy-Paste-Fehler hier würde dem LLM einen Namen anbieten, den dispatch()
// nie erreicht.
for (const [key, def] of Object.entries(TOOL_DEFINITIONS)) {
  assert.strictEqual(def.name, key, `TOOL_DEFINITIONS["${key}"].name ist "${def.name}"`);
}

// --- 5) Umkehrung (T-464): jedes Tool in TOOL_GROUPS hat eine Definition ----
// Vorher nur ein Hinweis — so blieben neun schreibende Kunden-Tools monatelang
// unsichtbar, obwohl die Einstellungen sie als aktiv auswiesen. ws_* kommen aus
// WorkspaceAgentTools.definitions() und sind hier ausgenommen.
const withoutDefinition = ALL_TOOL_NAMES.filter((n) => !TOOL_DEFINITIONS[n] && !WORKSPACE_AGENT_TOOLS_SET.has(n));
assert.deepStrictEqual(
  withoutDefinition,
  [],
  `Tools in TOOL_GROUPS ohne Definition (das Modell sähe sie nie): ${withoutDefinition.join(', ')}`,
);

// --- 6) Die neun schreibenden Kunden-Tools erreichen dispatch() ------------
// Eine Definition ohne dispatch-Case ergäbe "Unknown tool" zur Laufzeit. Mit
// Attrappen statt Mongo: geprüft wird die Verdrahtung Argument → Service.
(async () => {
  const calls = [];
  const oid = (h) => ({ toString: () => h });
  const P = 'a'.repeat(24);
  const OTHER = 'b'.repeat(24);
  const C = 'c'.repeat(24);
  const L = 'd'.repeat(24);
  const L2 = 'e'.repeat(24);
  const doc = (extra) => ({ _id: oid('f'.repeat(24)), customerId: oid(C), projectId: oid(P), name: 'x', status: 'active', ...extra });
  const svc = Object.create(ChatToolsService.prototype);
  svc.logger = { warn() {}, log() {} };
  svc.customers = {
    create: async (dto) => (calls.push(['customers.create', dto]), doc({ name: dto.name })),
    update: async (id, dto) => (calls.push(['customers.update', id, dto]), doc({})),
    archive: async (id) => (calls.push(['customers.archive', id]), doc({ status: 'archived' })),
    createProjectLink: async (cid, dto) => (calls.push(['customers.createProjectLink', cid, dto]), doc({})),
    updateProjectLink: async (cid, lid, dto) => (calls.push(['customers.updateProjectLink', cid, lid, dto]), doc({})),
    deleteProjectLink: async (cid, lid) => { calls.push(['customers.deleteProjectLink', cid, lid]); },
    findProjectLinks: async () => [
      { _id: oid(L), projectId: oid(P) },
      { _id: oid(L2), projectId: oid(OTHER) },
    ],
  };
  svc.contacts = {
    create: async (cid, dto) => (calls.push(['contacts.create', cid, dto]), doc({ name: dto.name })),
    update: async (id, dto) => (calls.push(['contacts.update', id, dto]), doc({})),
    remove: async (id) => { calls.push(['contacts.remove', id]); },
  };
  const run = (name, args, projectId = P) => svc.dispatch(name, args, projectId);

  const cases = [
    ['customer_create', { name: 'Neu', status: 'lead', tags: ['a'] }, 'customers.create'],
    ['customer_update', { id: C, website: 'https://x' }, 'customers.update'],
    ['customer_archive', { id: C }, 'customers.archive'],
    ['customer_project_link', { customerId: C, role: 'prod' }, 'customers.createProjectLink'],
    ['customer_project_update', { customerId: C, linkId: L, status: 'paused' }, 'customers.updateProjectLink'],
    ['customer_project_unlink', { customerId: C, linkId: L }, 'customers.deleteProjectLink'],
    ['contact_create', { customerId: C, name: 'Ada', isPrimary: true }, 'contacts.create'],
    ['contact_update', { id: C, phone: '1' }, 'contacts.update'],
    ['contact_delete', { id: C }, 'contacts.remove'],
  ];
  for (const [name, args, target] of cases) {
    assert.ok(TOOL_GROUPS_CUSTOMER_WRITE.includes(name), `${name} fehlt in customer_write`);
    for (const req of TOOL_DEFINITIONS[name].parameters.required ?? []) {
      assert.ok(req in args, `Testfall ${name} lässt Pflichtfeld ${req} aus`);
    }
    calls.length = 0;
    const res = await run(name, args);
    assert.strictEqual(res.success, true, `${name}: ${res.error}`);
    assert.strictEqual(calls[0] && calls[0][0], target, `${name} ruft nicht ${target}`);
  }

  // Link wird immer mit dem Sitzungsprojekt angelegt, nicht mit LLM-Angaben.
  calls.length = 0;
  await run('customer_project_link', { customerId: C, projectId: OTHER });
  assert.strictEqual(calls[0][2].projectId, P, 'customer_project_link nimmt nicht das Sitzungsprojekt');
  // Ohne Chat-Projekt kein Link.
  assert.strictEqual((await run('customer_project_link', { customerId: C }, null)).success, false);

  // Fremde Verknüpfung (anderes Projekt) wird abgelehnt, bevor der Service schreibt.
  for (const name of ['customer_project_update', 'customer_project_unlink']) {
    calls.length = 0;
    const res = await run(name, { customerId: C, linkId: L2 });
    assert.strictEqual(res.success, false, `${name} ändert die Verknüpfung eines fremden Projekts`);
    assert.deepStrictEqual(calls, [], `${name} hat trotz Ablehnung geschrieben`);
    assert.strictEqual((await run(name, { customerId: C, linkId: L }, null)).success, false, `${name} ohne Chat-Projekt`);
  }

  // Die neun sind schreibend (Bestätigung im Chat) und nicht dauerhaft gesperrt.
  for (const [name] of cases) {
    assert.ok(m.WRITE_TOOL_NAMES.has(name), `${name} fehlt in WRITE_TOOL_NAMES (keine Bestätigung)`);
    assert.ok(!m.PERMANENTLY_BLOCKED_TOOLS.has(name), `${name} ist dauerhaft gesperrt`);
  }

  console.log(
    `chat-tool-definitions-check OK — ${offered.length} von ${ALL_TOOL_NAMES.length} Tools angeboten, alle mit Definition; ` +
      `${cases.length} Kunden-Schreibtools verdrahtet, Projektbindung der Verknüpfungen geprüft`,
  );
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
