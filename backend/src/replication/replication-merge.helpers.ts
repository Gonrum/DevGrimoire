/**
 * Business-key merge of independently created containers (M-41, T-368).
 *
 * Two instances may each create a customer or project named "Acme" with
 * different `_id`s. Both name fields carry a unique index, so without a merge
 * the second one could never be stored on the other side. The merge makes
 * both instances converge on ONE id: the lexicographically smaller hex id
 * wins on both sides, so each side reaches the same decision on its own.
 *
 * Pure: no Nest, no Mongo. Unit-tested by scripts/replication-merge-check.cjs.
 */
import { formatEntityNumber } from '../common/number-format';

export type ContainerKind = 'project' | 'customer';

/** Trim, lowercase, collapse inner whitespace. Empty for non-strings. */
export function normalizeBusinessKey(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

/** Case-insensitive exact-match regex for a normalized key. The stored name
 *  may differ in case or inner whitespace, so match `\s+` between words. */
export function businessKeyRegex(normalized: string): RegExp {
  const words = normalized.split(' ').map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`^\\s*${words.join('\\s+')}\\s*$`, 'i');
}

/** The id both sides keep: the smaller 24-hex id. */
export function pickWinner(a: string, b: string): string {
  return a.toLowerCase() <= b.toLowerCase() ? a : b;
}

/**
 * Reference fields that point at a container, per kind. Rewritten on every
 * collection when a container is re-keyed — including the access lists of
 * users and API keys, otherwise a scoped user would lose the merged project.
 */
export const CONTAINER_REF_FIELDS: Record<ContainerKind, readonly string[]> = {
  project: ['projectId', 'projectIds', 'scope.projectIds', 'allowedProjectIds'],
  customer: ['customerId', 'customerIds', 'scope.customerIds', 'allowedCustomerIds'],
};

/** Collections a re-key must never touch: engine internals and Mongo's own. */
export function isRekeyExempt(collection: string): boolean {
  return collection.startsWith('system.') || collection.startsWith('replication_');
}

/** Collections whose unique `number` is a human reference, not an identity:
 *  a clash is resolved by renumbering, never by dropping a document. */
export const NUMBERED_COLLECTIONS: Readonly<Record<string, 'todo' | 'milestone'>> = {
  todos: 'todo',
  milestones: 'milestone',
};

/**
 * Collections whose other unique keys mean "the same logical thing" (one soul
 * per project, one environment per name, one secret per key, one link per
 * customer/project pair). Two documents clashing there are duplicates of one
 * entity: the smaller id keeps the slot, the newer content wins.
 */
export const SAME_ENTITY_UNIQUE_COLLECTIONS: ReadonlySet<string> = new Set([
  'souls', 'harnesses', 'environments', 'secrets', 'customerprojectlinks',
]);

/** Which document keeps a contested unique slot. */
export function contestedSlotWinner(localId: string, incomingId: string): 'local' | 'incoming' {
  return pickWinner(localId, incomingId) === localId ? 'local' : 'incoming';
}

/**
 * Display number for a renumbered todo/milestone. Projects use their own
 * pattern (same function as creation); customer todos are `CT-<n>`.
 */
export function renumberedDisplay(
  kind: 'todo' | 'milestone',
  seq: number,
  project: { name?: unknown; todoNumberFormat?: unknown; milestoneNumberFormat?: unknown } | null,
): string {
  if (!project) return `CT-${seq}`;
  const name = typeof project.name === 'string' ? project.name : '';
  const pattern = kind === 'todo' ? project.todoNumberFormat : project.milestoneNumberFormat;
  return formatEntityNumber(
    typeof pattern === 'string' && pattern ? pattern : '{type}-{n}',
    seq,
    name,
    kind === 'todo' ? 'T' : 'M',
  );
}
