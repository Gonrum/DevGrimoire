/**
 * Replication direction per project / customer (M-41, T-367).
 *
 * The direction is seen from the instance that stores it:
 *   - `push`: my changes go to the peer, nothing comes in
 *   - `pull`: changes come in from the peer, mine stay here
 *   - `both`: both ways
 *   - `off`:  nothing
 *
 * A change flows from A to B only if A allows outbound AND B allows inbound.
 * The sender checks its outbound side, the receiver its inbound side, so the
 * intersection holds without either side knowing the other's setting.
 *
 * `replicationConfig.enabled` stays next to `direction` (derived, never set on
 * its own): older peers and every existing `'replicationConfig.enabled': true`
 * query keep working. A document without `direction` is read from `enabled`
 * (true → both, otherwise off) — no data migration needed.
 *
 * Pure: no Nest, no Mongo. Unit-tested by scripts/replication-direction-check.cjs.
 */
import { isRecord } from './replication-narrow.helpers';

export const REPLICATION_DIRECTIONS = ['off', 'push', 'pull', 'both'] as const;
export type ReplicationDirection = (typeof REPLICATION_DIRECTIONS)[number];

/** Which side of the intersection a check is about. */
export type ReplicationFlow = 'outbound' | 'inbound';

export interface ReplicationConfigValue {
  enabled: boolean;
  direction: ReplicationDirection;
}

/** A known direction, or null. */
export function asDirection(value: unknown): ReplicationDirection | null {
  return REPLICATION_DIRECTIONS.find((d) => d === value) ?? null;
}

/**
 * Effective direction of a stored `replicationConfig`. An explicit valid
 * `direction` wins; otherwise the legacy boolean decides. Anything unreadable
 * is `off` — replication is opt-in, an unknown value must never open it.
 */
export function resolveDirection(config: unknown): ReplicationDirection {
  if (!isRecord(config)) return 'off';
  const explicit = asDirection(config.direction);
  if (explicit) return explicit;
  return config.enabled === true ? 'both' : 'off';
}

export function allowsFlow(direction: ReplicationDirection, flow: ReplicationFlow): boolean {
  if (flow === 'outbound') return direction === 'push' || direction === 'both';
  return direction === 'pull' || direction === 'both';
}

/**
 * The receiver's direction for a container it learns about through bootstrap:
 * the sender pushes, so the receiver pulls (and vice versa). `both` and `off`
 * mirror to themselves.
 */
export function mirrorDirection(direction: ReplicationDirection): ReplicationDirection {
  if (direction === 'push') return 'pull';
  if (direction === 'pull') return 'push';
  return direction;
}

/** The stored form. `enabled` is derived so older peers read it correctly. */
export function toReplicationConfig(direction: ReplicationDirection): ReplicationConfigValue {
  return { enabled: direction !== 'off', direction };
}

/**
 * Direction from a request body: `{ direction }`, or the legacy `{ enabled }`
 * an older peer sends to `PATCH /replication/projects/:id`. `direction` wins
 * when both are present. Null when neither is usable (caller answers 400).
 */
export function parseDirectionBody(body: unknown): ReplicationDirection | null {
  if (!isRecord(body)) return null;
  if (body.direction !== undefined) return asDirection(body.direction);
  if (typeof body.enabled === 'boolean') return body.enabled ? 'both' : 'off';
  return null;
}

/**
 * Mongo filter matching containers whose effective direction allows `flow`.
 * Mirrors `resolveDirection`: an explicit direction decides, a missing one
 * falls back to `enabled: true` (= both, which allows either flow).
 */
export function directionFilter(flow: ReplicationFlow): Record<string, unknown> {
  const allowed = flow === 'outbound' ? ['push', 'both'] : ['pull', 'both'];
  return {
    $or: [
      { 'replicationConfig.direction': { $in: allowed } },
      {
        'replicationConfig.direction': { $exists: false },
        'replicationConfig.enabled': true,
      },
    ],
  };
}
