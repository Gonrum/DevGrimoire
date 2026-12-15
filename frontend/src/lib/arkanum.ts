/**
 * "Arkanum" groups the global tool pages under one top-bar entry; a sidebar
 * switches between them. The pages keep their own URLs, so existing links and
 * bookmarks stay valid.
 */
export const ARKANUM_SECTIONS = ['recurring', 'workflows', 'research', 'stacks'] as const;
export type ArkanumSection = (typeof ARKANUM_SECTIONS)[number];

export const ARKANUM_ROOT: Record<ArkanumSection, string> = {
  recurring: '/recurring-tasks',
  workflows: '/workflows',
  research: '/research',
  stacks: '/stacks',
};

export const ARKANUM_LABEL_KEY: Record<ArkanumSection, string> = {
  recurring: 'nav.recurringTasks',
  workflows: 'nav.workflows',
  research: 'nav.research',
  stacks: 'nav.stacks',
};

const LAST_KEY = 'dg.arkanum.last';

/** The section a path belongs to, or null outside the Arkanum. */
export function arkanumSectionFor(pathname: string): ArkanumSection | null {
  for (const section of ARKANUM_SECTIONS) {
    const root = ARKANUM_ROOT[section];
    if (pathname === root || pathname.startsWith(`${root}/`)) return section;
  }
  return null;
}

/** The workflow editor is a canvas: its sidebar starts collapsed. */
export function isArkanumCanvas(pathname: string): boolean {
  return /^\/workflows\/[^/]+$/.test(pathname);
}

function isSection(value: string | null): value is ArkanumSection {
  return value !== null && (ARKANUM_SECTIONS as readonly string[]).includes(value);
}

/** Where the top-bar entry leads: the last section used, else the first. */
export function arkanumEntryPath(): string {
  let stored: string | null = null;
  try { stored = localStorage.getItem(LAST_KEY); } catch { /* storage unavailable */ }
  return ARKANUM_ROOT[isSection(stored) ? stored : ARKANUM_SECTIONS[0]];
}

export function rememberArkanumSection(section: ArkanumSection): void {
  try { localStorage.setItem(LAST_KEY, section); } catch { /* storage unavailable */ }
}
