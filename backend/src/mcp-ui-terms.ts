/**
 * UI terms of the German frontend, per MCP tool prefix.
 *
 * The UI names entities differently from the tools ("Werkstatt" for
 * workspace_*, "Quests" for todo_*, "Artefakte" for milestones). A user who
 * says "leg eine Werkstatt an" should land on workspace_create without a
 * question back, so every tool description ends with the UI term(s).
 *
 * Source of truth is the frontend locale: every term names the i18n key it
 * was taken from, and `check:mcp-ui-terms` fails when frontend/src/locales/de.json
 * no longer holds that exact text. The backend image does not ship the
 * frontend, so the terms are copied here instead of read at runtime.
 */

export interface UiTerm {
  /** Exact text of the i18n key in de.json. */
  term: string;
  /** Dotted key in frontend/src/locales/de.json. */
  i18nKey: string;
  /** Where the term appears, when one prefix has several. */
  where?: string;
  /** Word shown to the model when the i18n text is longer (a heading holding the singular). */
  display?: string;
}

export interface UiTermEntry {
  /** Tool-name prefix without the trailing underscore; longest prefix wins. */
  prefix: string;
  terms: UiTerm[];
  /** Disambiguation for a term that also names something else in the UI. */
  note?: string;
}

const tab = (key: string, term: string, where?: string): UiTerm => ({
  term,
  i18nKey: `projectDetail.tab.${key}`,
  ...(where ? { where } : {}),
});
const customerTab = (key: string, term: string): UiTerm => ({
  term,
  i18nKey: `customers.tab.${key}`,
  where: 'Kunde',
});

export const UI_TERMS: readonly UiTermEntry[] = [
  { prefix: 'project', terms: [{ term: 'Kapitel', i18nKey: 'nav.projects' }] },
  { prefix: 'todo', terms: [tab('todos', 'Quests'), customerTab('todos', 'Kunden-Quests')] },
  {
    prefix: 'milestone',
    terms: [tab('milestones', 'Artefakte')],
    note: 'nicht zu verwechseln mit Recherche-Artefakten (research_artifact_*)',
  },
  {
    prefix: 'session',
    terms: [tab('sessions', 'Rituale', 'Projekt')],
    note: 'beim Kunden heißen die Workflows „Rituale“ (workflow_*)',
  },
  { prefix: 'knowledge', terms: [tab('knowledge', 'Wissen'), customerTab('knowledge', 'Lore')] },
  { prefix: 'knowledge_graph', terms: [tab('graph', 'Wissensgraph')] },
  { prefix: 'changelog', terms: [tab('changelog', 'Chroniken')] },
  { prefix: 'manual', terms: [tab('manual', 'Foliant'), customerTab('manual', 'Kompendium')] },
  { prefix: 'oracle', terms: [tab('oracle', 'Orakel')] },
  { prefix: 'research', terms: [tab('research', 'Studien'), { term: 'Recherche', i18nKey: 'nav.research' }] },
  { prefix: 'research_topic', terms: [{ term: 'Recherche-Themen', i18nKey: 'researchTopics.overviewTitle' }] },
  { prefix: 'snippet', terms: [tab('snippets', 'Runen'), customerTab('snippets', 'Codestücke')] },
  { prefix: 'attachment', terms: [tab('files', 'Pergamente')] },
  { prefix: 'feature', terms: [tab('features', 'Fähigkeiten')] },
  { prefix: 'schema', terms: [tab('schemas', 'Blaupausen')] },
  { prefix: 'dependency', terms: [tab('dependencies', 'Zutaten')] },
  { prefix: 'soul', terms: [tab('soul', 'Seele'), customerTab('soul', 'Mandantenseele')] },
  { prefix: 'harness', terms: [tab('soul', 'Seele'), customerTab('soul', 'Mandantenseele')] },
  {
    prefix: 'workspace',
    terms: [
      { term: 'Werkstatt nicht gefunden', i18nKey: 'ide.notFoundTitle', display: 'Werkstatt' },
      tab('workspaces', 'Werkstätten'),
    ],
  },
  { prefix: 'environment', terms: [tab('environments', 'Reiche')] },
  { prefix: 'secret', terms: [tab('secrets', 'Siegel')] },
  { prefix: 'request', terms: [tab('httpRequests', 'API-Werkbank')] },
  { prefix: 'ssh', terms: [tab('ssh', 'Server')] },
  { prefix: 'kube', terms: [tab('kube', 'Cluster')] },
  { prefix: 'recurring_task', terms: [tab('recurringTasks', 'Riten'), { term: 'Wiederkehrend', i18nKey: 'nav.recurringTasks' }] },
  { prefix: 'commit', terms: [tab('commits', 'Vermerke')] },
  { prefix: 'log', terms: [tab('logs', 'Protokolle')] },
  { prefix: 'stack', terms: [{ term: 'Baupläne', i18nKey: 'nav.stacks' }] },
  { prefix: 'workflow', terms: [customerTab('workflows', 'Rituale')] },
  { prefix: 'monitor', terms: [customerTab('monitoring', 'Observatorium')] },
  { prefix: 'customer_project', terms: [customerTab('projects', 'Einsätze')] },
];

const BY_PREFIX = new Map(UI_TERMS.map((e) => [e.prefix, e]));

/** Entry for a tool name by its longest matching prefix (`knowledge_graph_link` → knowledge_graph). */
export function uiTermsFor(toolName: string): UiTermEntry | undefined {
  const parts = toolName.split('_');
  for (let n = parts.length - 1; n >= 1; n -= 1) {
    const entry = BY_PREFIX.get(parts.slice(0, n).join('_'));
    if (entry) return entry;
  }
  return undefined;
}

function displayTerms(entry: UiTermEntry): string[] {
  const out: string[] = [];
  for (const t of entry.terms) {
    const word = t.display ?? t.term;
    const label = t.where ? `„${word}“ (${t.where})` : `„${word}“`;
    if (!out.includes(label)) out.push(label);
  }
  return out;
}

/** The sentence appended to a tool description, or '' when the UI uses the tool's own name. */
export function uiTermSuffix(toolName: string): string {
  const entry = uiTermsFor(toolName);
  if (!entry) return '';
  const note = entry.note ? `; ${entry.note}` : '';
  return `UI-Begriff: ${displayTerms(entry).join(', ')}${note}.`;
}

/** Tool list with the UI-term sentence appended to every description it applies to. */
export function withUiTerms<T extends { name: string; description?: string }>(tools: readonly T[]): T[] {
  return tools.map((tool) => {
    const suffix = uiTermSuffix(tool.name);
    if (!suffix) return tool;
    const base = (tool.description ?? '').trimEnd();
    return { ...tool, description: base ? `${base} ${suffix}` : suffix };
  });
}
