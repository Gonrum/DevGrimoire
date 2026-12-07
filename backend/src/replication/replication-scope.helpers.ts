/**
 * Scope routing for replicated documents (M-41, T-367/T-368).
 *
 * Every replicated document belongs to a project, a customer, or — for the
 * customer↔project link — to both. Whether it may flow is decided by the
 * direction of that container on the deciding instance (sender: outbound,
 * receiver: inbound). Both engines use these helpers, so the rule exists once.
 *
 * Pure: no Nest, no Mongo. Unit-tested by scripts/replication-scope-check.cjs.
 */
import { getReplicatedByCollection, LINK_COLLECTION } from './replication-collections';
import { ReplicationDirection, ReplicationFlow, allowsFlow } from './replication-direction.helpers';
import { isRecord } from './replication-narrow.helpers';
import { idToString, isUnknownArray } from '../common/tool-args';

/** Direction per container id (hex string), as loaded on one instance. */
export interface ScopeSnapshot {
  projects: Map<string, ReplicationDirection>;
  customers: Map<string, ReplicationDirection>;
}

/** The container references of one document / log entry. */
export interface ScopeRefs {
  collection: string;
  projectId: string | null;
  projectIds: string[] | null;
  customerId: string | null;
}

export function emptySnapshot(): ScopeSnapshot {
  return { projects: new Map(), customers: new Map() };
}

/** Hex string of an id-like value (ObjectId or string); undefined otherwise. */
export function idToHex(value: unknown): string | undefined {
  if (typeof value === 'number') return undefined;
  return idToString(value);
}

/**
 * Container references of a document in `collection`. A root's own `_id` is
 * its scope. Multi-project entities carry a project list (ResearchTopic nests
 * it under `scope.projectIds`). Everything else reads `projectId` and
 * `customerId`.
 */
export function extractRefs(
  collection: string,
  documentId: string,
  doc: Record<string, unknown> | null | undefined,
): ScopeRefs {
  const entry = getReplicatedByCollection(collection);
  if (entry?.root === 'project') {
    return { collection, projectId: documentId, projectIds: null, customerId: null };
  }
  if (entry?.root === 'customer') {
    return { collection, projectId: null, projectIds: null, customerId: documentId };
  }
  const customerId = idToHex(doc?.customerId) ?? null;
  if (entry?.multiProject) {
    const scope = doc?.scope;
    const raw: unknown = entry.entity === 'research-topic'
      ? (isRecord(scope) ? scope.projectIds : undefined)
      : doc?.projectIds;
    const list: unknown[] = isUnknownArray(raw) ? raw : [];
    return {
      collection,
      projectId: null,
      projectIds: list.map((p) => idToHex(p) ?? '').filter((p) => p !== ''),
      customerId,
    };
  }
  return { collection, projectId: idToHex(doc?.projectId) ?? null, projectIds: null, customerId };
}

/** All project ids of a refs record (single or multi). */
export function refProjectIds(refs: { projectId: string | null; projectIds?: string[] | null }): string[] {
  if (refs.projectId != null) return [refs.projectId];
  return refs.projectIds ?? [];
}

function allows(map: Map<string, ReplicationDirection>, id: string, flow: ReplicationFlow): boolean {
  const dir = map.get(id);
  return dir !== undefined && allowsFlow(dir, flow);
}

/**
 * Whether a document with these references may flow in `flow` direction on
 * the instance that owns `snapshot`.
 *
 *  - customer↔project link: the project AND the customer must allow it
 *  - project-bound (projectId / projectIds): at least one project allows it
 *  - customer-bound (customerId, no project): the customer allows it
 *  - neither: never (global entities stay per instance)
 */
export function isRefsAllowed(
  refs: { collection: string; projectId: string | null; projectIds?: string[] | null; customerId?: string | null },
  snapshot: ScopeSnapshot,
  flow: ReplicationFlow,
): boolean {
  const projects = refProjectIds(refs);
  const customerId = refs.customerId ?? null;
  if (refs.collection === LINK_COLLECTION) {
    if (projects.length === 0 || !customerId) return false;
    return projects.some((p) => allows(snapshot.projects, p, flow))
      && allows(snapshot.customers, customerId, flow);
  }
  if (projects.length > 0) return projects.some((p) => allows(snapshot.projects, p, flow));
  if (customerId) return allows(snapshot.customers, customerId, flow);
  return false;
}
