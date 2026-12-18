import type { LucideIcon } from 'lucide-react';
import { Library, Boxes, ServerCog, Hourglass } from 'lucide-react';
import { PROJECT_AREAS, type AreaKey } from '../../lib/project-areas';
import { TAB_ICON, isTab, type Tab } from './tabs';

/** Single areas reuse the icon of their only tab; group areas get their own. */
export const AREA_ICON: Record<AreaKey, LucideIcon> = {
  overview: TAB_ICON.overview,
  todos: TAB_ICON.todos,
  milestones: TAB_ICON.milestones,
  oracle: TAB_ICON.oracle,
  library: Library,
  inventory: Boxes,
  chamber: ServerCog,
  annals: Hourglass,
  soul: TAB_ICON.soul,
};

export const AREA_LABEL_KEY: Record<AreaKey, string> = {
  overview: 'projectDetail.tab.overview',
  todos: 'projectDetail.tab.todos',
  milestones: 'projectDetail.tab.milestones',
  oracle: 'projectDetail.tab.oracle',
  library: 'sidebar.knowledge',
  inventory: 'sidebar.catalog',
  chamber: 'sidebar.system',
  annals: 'sidebar.history',
  soul: 'projectDetail.tab.soul',
};

/** i18n key of each tab's label. */
export const TAB_LABEL_KEY: Record<Tab, string> = {
  overview: 'projectDetail.tab.overview', todos: 'projectDetail.tab.todos',
  milestones: 'projectDetail.tab.milestones', sessions: 'projectDetail.tab.sessions',
  activity: 'projectDetail.tab.activity', knowledge: 'projectDetail.tab.knowledge',
  changelog: 'projectDetail.tab.changelog', manual: 'projectDetail.tab.manual',
  'docs-health': 'projectDetail.tab.docsHealth', graph: 'projectDetail.tab.graph',
  oracle: 'projectDetail.tab.oracle', research: 'projectDetail.tab.research',
  snippets: 'projectDetail.tab.snippets', files: 'projectDetail.tab.files',
  features: 'projectDetail.tab.features', schemas: 'projectDetail.tab.schemas',
  dependencies: 'projectDetail.tab.dependencies', releases: 'projectDetail.tab.releases',
  soul: 'projectDetail.tab.soul', workspaces: 'projectDetail.tab.workspaces',
  environments: 'projectDetail.tab.environments', secrets: 'projectDetail.tab.secrets',
  'http-requests': 'projectDetail.tab.httpRequests', ssh: 'projectDetail.tab.ssh',
  kube: 'projectDetail.tab.kube', 'recurring-tasks': 'projectDetail.tab.recurringTasks',
  workflows: 'nav.workflows', commits: 'projectDetail.tab.commits',
  logs: 'projectDetail.tab.logs', access: 'projectDetail.tab.access',
};

/** i18n key of each tab's explanation (tooltip / info icon); `workflows` and `access` have none. */
export const TAB_DESC_KEY: Partial<Record<Tab, string>> = {
  overview: 'projectDetail.tabDesc.overview', todos: 'projectDetail.tabDesc.todos',
  milestones: 'projectDetail.tabDesc.milestones', sessions: 'projectDetail.tabDesc.sessions',
  knowledge: 'projectDetail.tabDesc.knowledge', changelog: 'projectDetail.tabDesc.changelog',
  research: 'projectDetail.tabDesc.research', snippets: 'projectDetail.tabDesc.snippets',
  features: 'projectDetail.tabDesc.features', schemas: 'projectDetail.tabDesc.schemas',
  dependencies: 'projectDetail.tabDesc.dependencies', releases: 'projectDetail.tabDesc.releases',
  workspaces: 'projectDetail.tabDesc.workspaces', environments: 'projectDetail.tabDesc.environments',
  secrets: 'projectDetail.tabDesc.secrets', 'http-requests': 'projectDetail.tabDesc.httpRequests',
  ssh: 'projectDetail.tabDesc.ssh', kube: 'projectDetail.tabDesc.kube',
  'recurring-tasks': 'projectDetail.tabDesc.recurringTasks', commits: 'projectDetail.tabDesc.commits',
  files: 'projectDetail.tabDesc.files', logs: 'projectDetail.tabDesc.logs',
  activity: 'projectDetail.tabDesc.activity', manual: 'projectDetail.tabDesc.manual',
  'docs-health': 'projectDetail.tabDesc.docsHealth', graph: 'projectDetail.tabDesc.graph',
  oracle: 'projectDetail.tabDesc.oracle', soul: 'projectDetail.tabDesc.soul',
};

/** Translated labels for every tab (the copy keeps the `Record<Tab, …>` shape without a cast). */
export function translateTabLabels(t: (key: string) => string): Record<Tab, string> {
  const out: Record<Tab, string> = { ...TAB_LABEL_KEY };
  for (const key of Object.keys(TAB_LABEL_KEY)) {
    if (isTab(key)) out[key] = t(TAB_LABEL_KEY[key]);
  }
  return out;
}

/** Every tab that lives in an area, in sidebar/strip order; `files` only with storage. */
export function projectAvailableTabs(storageEnabled: boolean): Tab[] {
  return PROJECT_AREAS.flatMap((area) => area.tabs)
    .filter(isTab)
    .filter((tab) => storageEnabled || tab !== 'files');
}

function rememberedTabKey(area: AreaKey): string {
  return `dg.projectArea.${area}`;
}

/** Last sub-tab opened in a group area (any string; validated by `resolveAreaTarget`). */
export function readRememberedTab(area: AreaKey): string | null {
  try { return localStorage.getItem(rememberedTabKey(area)); } catch { return null; }
}

export function rememberAreaTab(area: AreaKey, tab: Tab): void {
  try { localStorage.setItem(rememberedTabKey(area), tab); } catch { /* storage unavailable */ }
}
