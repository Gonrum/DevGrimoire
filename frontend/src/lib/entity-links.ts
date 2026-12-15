export const LINKABLE_ENTITIES = ['todo', 'knowledge', 'manual', 'changelog', 'snippet', 'research'] as const;
export type LinkableEntity = (typeof LINKABLE_ENTITIES)[number];

const HEX24 = /^[0-9a-f]{24}$/i;

export function isLinkable(value: string): value is LinkableEntity {
  return LINKABLE_ENTITIES.some((e) => e === value);
}

/** Accepts exactly `/open/<entity>/<24-hex id>` (no host, query or extra segments). */
export function parseOpenLink(href: string): { entity: LinkableEntity; id: string } | null {
  const m = /^\/open\/([a-z]+)\/([0-9a-f]{24})$/i.exec(href);
  if (!m || !isLinkable(m[1]) || !HEX24.test(m[2])) return null;
  return { entity: m[1], id: m[2] };
}

// Values must match `Tab` in components/projects/tabs.ts.
const TAB_BY_ENTITY: Record<string, string> = {
  knowledge: 'knowledge',
  manual: 'manual',
  changelog: 'changelog',
  session: 'sessions',
  snippet: 'snippets',
  research: 'research',
  attachment: 'files',
  schema: 'schemas',
};

export type EntityTarget = { id: string; projectId?: string | null; customerId?: string | null };

/** Frontend route of an entry, or null when it has no page of its own. */
export function routeForEntity(entity: string, t: EntityTarget): string | null {
  const p = t.projectId || undefined;
  const c = t.customerId || undefined;
  if (entity === 'todo') {
    if (p) return `/projects/${p}/todos/${t.id}`;
    if (c) return `/customers/${c}/todos/${t.id}`;
    return null;
  }
  const tab = TAB_BY_ENTITY[entity];
  if (!tab) return null;
  if (entity === 'knowledge') {
    if (p) return `/projects/${p}?tab=knowledge&id=${t.id}`;
    if (c) return `/customers/${c}?tab=knowledge&id=${t.id}`;
    return null; // no global knowledge route exists
  }
  if (p) return `/projects/${p}?tab=${tab}`;
  if (entity === 'research') return `/research/${t.id}`;
  return null;
}

/** Route for a loaded record (as returned by the API, `_id` instead of `id`). */
export function resolveOpenTarget(
  entity: string,
  record: { _id: string; projectId?: string | null; customerId?: string | null } | null | undefined,
): string | null {
  if (!record) return null;
  return routeForEntity(entity, { id: record._id, projectId: record.projectId, customerId: record.customerId });
}
