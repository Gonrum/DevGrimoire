/**
 * Project detail sidebar: grouping of the flat tab set into areas.
 * Import-free on purpose (checked by scripts/project-areas-check.cjs), so tab
 * keys are plain strings here.
 */

export type AreaKey =
  | 'overview' | 'todos' | 'milestones' | 'oracle' | 'library'
  | 'inventory' | 'chamber' | 'annals' | 'soul';

/** `tabs` order is the tab-strip order; the array order of areas is the sidebar order. */
export interface AreaDef { key: AreaKey; tabs: readonly string[] }

export const PROJECT_AREAS: readonly AreaDef[] = [
  { key: 'overview', tabs: ['overview'] },
  { key: 'todos', tabs: ['todos'] },
  { key: 'milestones', tabs: ['milestones'] },
  { key: 'oracle', tabs: ['oracle'] },
  { key: 'library', tabs: ['knowledge', 'manual', 'research', 'snippets', 'files', 'docs-health', 'graph'] },
  { key: 'inventory', tabs: ['features', 'schemas', 'dependencies', 'releases', 'changelog'] },
  { key: 'chamber', tabs: ['workspaces', 'environments', 'secrets', 'ssh', 'kube', 'http-requests', 'workflows', 'recurring-tasks'] },
  { key: 'annals', tabs: ['activity', 'sessions', 'commits', 'logs'] },
  { key: 'soul', tabs: ['soul'] },
];

/** Tabs that left the tab set and live elsewhere. */
export const RELOCATED_TABS: readonly string[] = ['access'];

function defOf(area: AreaKey): AreaDef | undefined {
  return PROJECT_AREAS.find((a) => a.key === area);
}

export function areaOfTab(tab: string): AreaKey | null {
  return PROJECT_AREAS.find((a) => a.tabs.includes(tab))?.key ?? null;
}

export function isGroupArea(area: AreaKey): boolean {
  return (defOf(area)?.tabs.length ?? 0) > 1;
}

/** Tabs of the area that are currently available, in strip order. */
export function areaTabs(area: AreaKey, available: readonly string[]): string[] {
  return (defOf(area)?.tabs ?? []).filter((t) => available.includes(t));
}

/** Where a click on the area goes: remembered tab if it is an available tab of this area, else the first available. */
export function resolveAreaTarget(area: AreaKey, remembered: string | null, available: readonly string[]): string {
  const tabs = areaTabs(area, available);
  if (remembered !== null && tabs.includes(remembered)) return remembered;
  return tabs[0] ?? 'overview';
}

/** Tab to actually render for a requested tab: itself if available, else first available tab of its area, else 'overview'. */
export function effectiveTab(requested: string, available: readonly string[]): string {
  if (available.includes(requested)) return requested;
  const area = areaOfTab(requested);
  if (area === null) return 'overview';
  return areaTabs(area, available)[0] ?? 'overview';
}

export interface NavSearchHit { tab: string; area: AreaKey }

/** Case-insensitive substring match over sub-tab labels of group areas; strip order, no duplicates. Empty/blank query → []. */
export function searchTabs(query: string, labels: Readonly<Record<string, string>>, available: readonly string[]): NavSearchHit[] {
  const q = query.trim().toLowerCase();
  if (q === '') return [];
  const hits: NavSearchHit[] = [];
  for (const def of PROJECT_AREAS) {
    if (!isGroupArea(def.key)) continue;
    for (const tab of def.tabs) {
      if (!available.includes(tab)) continue;
      const label = labels[tab];
      if (typeof label === 'string' && label.toLowerCase().includes(q)) hits.push({ tab, area: def.key });
    }
  }
  return hits;
}
