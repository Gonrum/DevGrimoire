import { Injectable, Logger } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection, mongo } from 'mongoose';
import { getReplicatedByCollection } from './replication-collections';
import {
  allowsFlow,
  mirrorDirection,
  resolveDirection,
  toReplicationConfig,
} from './replication-direction.helpers';
import { ScopeSnapshot, extractRefs, idToHex, isRefsAllowed } from './replication-scope.helpers';
import {
  ContainerKind,
  NUMBERED_COLLECTIONS,
  SAME_ENTITY_UNIQUE_COLLECTIONS,
  contestedSlotWinner,
  renumberedDisplay,
} from './replication-merge.helpers';
import { ReplicationScopeService } from './replication-scope.service';
import { ReplicationMergeService } from './replication-merge.service';
import { ReplicationBackfillService } from './replication-backfill.service';
import { ApplyOutcome } from './replication-sync.types';
import { ReplDoc, errorMessage, isRecord, mongoErrorCode } from './replication-narrow.helpers';
import { toMs } from './replication-sync.helpers';

/** One inbound change, engine-neutral. */
export interface InboundChange {
  collection: string;
  documentId: string;
  op: 'upsert' | 'delete';
  /** The incoming document (a private copy the service may mutate). */
  document: Record<string, unknown> | null;
  peerInstanceId: string | null;
}

export type Admission =
  | { ok: true; documentId: string; document: Record<string, unknown> | null }
  | { ok: false; outcome: ApplyOutcome; reason: string };

export type WriteResult =
  | { outcome: 'applied' }
  | { outcome: 'skipped_conflict'; reason: string };

/** Scope state for one batch of inbound changes. Containers bootstrapped or
 *  merged inside the batch are added, so their members in the same batch pass. */
export interface InboundBatch {
  snapshot: ScopeSnapshot;
}

/** Fields of a duplicate-key error (driver puts them on the error object). */
function duplicateKey(err: unknown): { keyPattern: Record<string, unknown>; keyValue: Record<string, unknown> } | null {
  if (mongoErrorCode(err) !== 11000 || !isRecord(err)) return null;
  const keyPattern = isRecord(err.keyPattern) ? err.keyPattern : {};
  const keyValue = isRecord(err.keyValue) ? err.keyValue : {};
  return { keyPattern, keyValue };
}

/**
 * Shared inbound path of both replication engines (M-41).
 *
 * `admit` decides whether a change may be applied here and prepares it:
 * alias remapping, direction check (inbound side of the intersection),
 * bootstrap of unknown containers with the mirrored direction, business-key
 * merge, and keeping the local `replicationConfig` (it is instance-local).
 *
 * `write` stores the prepared document and resolves unique-key clashes that
 * replication creates (todo/milestone numbers, one-per-scope entities). The
 * LWW decision stays in each engine — it sits between the two calls.
 */
@Injectable()
export class ReplicationInboundService {
  private readonly logger = new Logger(ReplicationInboundService.name);

  constructor(
    @InjectConnection() private readonly connection: Connection,
    private scope: ReplicationScopeService,
    private merge: ReplicationMergeService,
    private backfill: ReplicationBackfillService,
  ) {}

  async beginBatch(): Promise<InboundBatch> {
    return { snapshot: await this.scope.snapshot() };
  }

  private db(): mongo.Db {
    const db = this.connection.db;
    if (!db) throw new Error('database not available');
    return db;
  }

  async admit(batch: InboundBatch, change: InboundChange): Promise<Admission> {
    const entry = getReplicatedByCollection(change.collection);
    if (!entry) {
      return { ok: false, outcome: 'skipped_notreplicated', reason: `not a replicated collection: ${change.collection}` };
    }
    const { ObjectId } = await import('mongodb');
    const kind: ContainerKind | undefined = entry.root;
    const documentId = kind ? await this.merge.resolveAlias(kind, change.documentId) : change.documentId;
    if (!ObjectId.isValid(documentId)) {
      return { ok: false, outcome: 'skipped_invalid', reason: 'invalid documentId' };
    }
    const oid = new ObjectId(documentId);
    const doc = change.document ? { ...change.document } : null;
    if (doc) await this.merge.remapDocument(doc);
    const coll = this.db().collection<ReplDoc>(change.collection);

    if (kind) return this.admitContainer(batch, kind, change, documentId, oid, doc);

    if (change.op === 'delete') {
      const local = await coll.findOne({ _id: oid });
      // Nothing here to delete: a no-op, but a handled one.
      if (!local) return { ok: true, documentId, document: null };
      const refs = extractRefs(change.collection, documentId, local);
      if (!isRefsAllowed(refs, batch.snapshot, 'inbound')) {
        return { ok: false, outcome: 'skipped_optin', reason: 'scope does not accept inbound replication' };
      }
      return { ok: true, documentId, document: null };
    }

    if (!doc) return { ok: false, outcome: 'skipped_invalid', reason: 'no document for upsert' };
    const refs = extractRefs(change.collection, documentId, doc);
    if (!isRefsAllowed(refs, batch.snapshot, 'inbound')) {
      return { ok: false, outcome: 'skipped_optin', reason: 'scope does not accept inbound replication' };
    }
    return { ok: true, documentId, document: doc };
  }

  private async admitContainer(
    batch: InboundBatch,
    kind: ContainerKind,
    change: InboundChange,
    documentId: string,
    oid: InstanceType<typeof mongo.ObjectId>,
    doc: Record<string, unknown> | null,
  ): Promise<Admission> {
    const map = kind === 'project' ? batch.snapshot.projects : batch.snapshot.customers;
    const coll = this.db().collection<ReplDoc>(change.collection);
    const local = await coll.findOne({ _id: oid }, { projection: { replicationConfig: 1 } });

    if (change.op === 'delete') {
      if (!local) return { ok: true, documentId, document: null };
      if (!allowsFlow(resolveDirection(local.replicationConfig), 'inbound')) {
        return { ok: false, outcome: 'skipped_optin', reason: `${kind} does not accept inbound replication` };
      }
      map.delete(documentId);
      return { ok: true, documentId, document: null };
    }

    if (!doc) return { ok: false, outcome: 'skipped_invalid', reason: 'no document for upsert' };

    if (local) {
      const dir = resolveDirection(local.replicationConfig);
      if (!allowsFlow(dir, 'inbound')) {
        return { ok: false, outcome: 'skipped_optin', reason: `${kind} does not accept inbound replication` };
      }
      // Instance-local setting: never take the sender's.
      doc.replicationConfig = local.replicationConfig;
      return { ok: true, documentId, document: doc };
    }

    // Unknown here → bootstrap, but only for a container the sender pushes.
    const senderDir = resolveDirection(doc.replicationConfig);
    if (!allowsFlow(senderDir, 'outbound')) {
      return { ok: false, outcome: 'skipped_optin', reason: `sender does not push this ${kind}` };
    }

    const decision = await this.merge.resolveIncoming(kind, documentId, doc, change.peerInstanceId);
    if (decision.action === 'conflict') {
      return { ok: false, outcome: 'skipped_optin', reason: decision.reason };
    }
    if (decision.action === 'kept-local') {
      // The peer re-keys its namesake once it receives ours; send ours now.
      await this.refreshContainer(kind, decision.localId);
      return { ok: false, outcome: 'skipped_merged', reason: `merged into local ${kind} ${decision.localId}` };
    }
    if (decision.action === 'rekeyed') {
      const moved = await coll.findOne({ _id: oid }, { projection: { replicationConfig: 1 } });
      const dir = resolveDirection(moved?.replicationConfig);
      doc.replicationConfig = moved?.replicationConfig ?? toReplicationConfig(dir);
      map.delete(decision.localId);
      if (dir !== 'off') map.set(documentId, dir);
      return { ok: true, documentId, document: doc };
    }

    const mirrored = mirrorDirection(senderDir);
    doc.replicationConfig = toReplicationConfig(mirrored);
    map.set(documentId, mirrored);
    return { ok: true, documentId, document: doc };
  }

  /** Re-send a container's current state (log: backfill; legacy: the caller's
   *  full sync picks it up). Best effort — a failure only delays convergence. */
  private async refreshContainer(kind: ContainerKind, id: string): Promise<void> {
    try {
      await this.backfill.refresh(kind, id);
    } catch (err) {
      this.logger.warn(`Refresh of ${kind} ${id} after merge failed: ${errorMessage(err)}`);
    }
  }

  /**
   * Cast a JSON-transported document back to BSON types through the Mongoose
   * schema of its collection (ObjectId refs, also nested and in arrays; dates;
   * numbers). The cast result is laid over the original, so unknown fields of
   * a newer sender and uncastable values survive. Collections without a
   * registered model only get their container refs (`projectId`,
   * `customerId`) cast — scope filters and unique indexes depend on them.
   */
  castDocument(collection: string, doc: Record<string, unknown>): Record<string, unknown> {
    for (const field of ['projectId', 'customerId']) {
      const v = doc[field];
      if (typeof v === 'string' && mongo.ObjectId.isValid(v) && /^[0-9a-f]{24}$/i.test(v)) {
        doc[field] = new mongo.ObjectId(v);
      }
    }
    // `?? {}`: test doubles of the connection carry no `models`.
    const models: Connection['models'] | undefined = this.connection.models;
    const model = Object.values(models ?? {}).find((m) => m.collection.collectionName === collection);
    if (!model) return doc;
    try {
      const cast: unknown = model.castObject(doc, { ignoreCastErrors: true });
      return isRecord(cast) ? { ...doc, ...cast } : doc;
    } catch (err) {
      this.logger.warn(`Schema cast for ${collection} failed, document unchanged: ${errorMessage(err)}`);
      return doc;
    }
  }

  /**
   * Upsert the prepared document by id. Unique-key clashes:
   *  - todo/milestone `number`: the smaller document id keeps the number; a
   *    losing LOCAL document is renumbered here, a losing INCOMING one is left
   *    to its origin (which renumbers and resends) → `skipped_conflict`
   *  - one-per-scope entities (soul, harness, environment, secret, link): the
   *    smaller id keeps the slot, the newer content wins, the other id goes
   *  - anything else (e.g. a container name) is rethrown to the caller
   * After a successful todo/milestone write the scope counter is raised so the
   * next local number cannot collide with a replicated one.
   */
  async write(
    collection: string,
    documentId: string,
    doc: Record<string, unknown>,
  ): Promise<WriteResult> {
    const { ObjectId } = await import('mongodb');
    const oid = new ObjectId(documentId);
    const coll = this.db().collection<ReplDoc>(collection);
    try {
      await coll.replaceOne({ _id: oid }, doc, { upsert: true });
    } catch (err) {
      const dup = duplicateKey(err);
      if (!dup) throw err;
      const resolved = await this.resolveClash(collection, documentId, doc, dup);
      if (resolved.outcome !== 'applied') return resolved;
    }
    await this.raiseCounter(collection, doc);
    return { outcome: 'applied' };
  }

  private async resolveClash(
    collection: string,
    documentId: string,
    doc: Record<string, unknown>,
    dup: { keyPattern: Record<string, unknown>; keyValue: Record<string, unknown> },
  ): Promise<WriteResult> {
    const { ObjectId } = await import('mongodb');
    const oid = new ObjectId(documentId);
    const coll = this.db().collection<ReplDoc>(collection);
    const filter: Record<string, unknown> = { ...dup.keyValue, _id: { $ne: oid } };
    const rival = await coll.findOne(filter);
    const rivalId = idToHex(rival?._id);
    if (!rival || !rivalId) throw new Error(`duplicate key in ${collection} without a visible rival`);
    const winner = contestedSlotWinner(rivalId, documentId);

    const numbered = NUMBERED_COLLECTIONS[collection];
    if (numbered && 'number' in dup.keyPattern) {
      if (winner === 'local') {
        return { outcome: 'skipped_conflict', reason: `number taken by local ${collection} ${rivalId}; origin renumbers` };
      }
      await this.renumber(collection, numbered, rival);
      await coll.replaceOne({ _id: oid }, doc, { upsert: true });
      return { outcome: 'applied' };
    }

    if (SAME_ENTITY_UNIQUE_COLLECTIONS.has(collection)) {
      const rivalMs = toMs(rival.updatedAt) ?? 0;
      const incomingMs = toMs(doc.updatedAt) ?? 0;
      if (winner === 'local') {
        // Keep our id; adopt the newer content. The change goes back to the
        // peer, which then drops its own duplicate the same way.
        if (incomingMs > rivalMs) await coll.replaceOne({ _id: rival._id }, doc);
        return { outcome: 'skipped_conflict', reason: `slot held by local ${collection} ${rivalId}` };
      }
      const content: Record<string, unknown> = incomingMs >= rivalMs ? doc : { ...rival };
      delete content._id;
      await coll.deleteOne({ _id: rival._id });
      await coll.replaceOne({ _id: oid }, content, { upsert: true });
      this.logger.log(`Replication: ${collection} ${rivalId} replaced by ${documentId} (same unique slot)`);
      return { outcome: 'applied' };
    }

    // A container renamed to a name another local container already has: a
    // retry cannot fix that, an admin has to rename one side. Terminal, so the
    // log engine does not retry it into the deadletter store.
    if (getReplicatedByCollection(collection)?.root) {
      return {
        outcome: 'skipped_conflict',
        reason: `${collection}: ${Object.keys(dup.keyValue).join(', ')} already used by local ${rivalId}`,
      };
    }
    throw new Error(`duplicate key in ${collection}: ${JSON.stringify(dup.keyValue)}`);
  }

  /** Counter scope of a numbered document, in the stored (ObjectId) form. */
  private counterFilter(entity: 'todo' | 'milestone', doc: Record<string, unknown>): Record<string, unknown> | null {
    const projectId = doc.projectId ?? null;
    const customerId = entity === 'todo' ? doc.customerId ?? null : null;
    if (projectId == null && customerId == null) return null;
    return { projectId: projectId ?? null, customerId: projectId != null ? null : customerId, entity };
  }

  private async raiseCounter(collection: string, doc: Record<string, unknown>): Promise<void> {
    const entity = NUMBERED_COLLECTIONS[collection];
    const n = doc.number;
    if (!entity || typeof n !== 'number' || !Number.isFinite(n)) return;
    const filter = this.counterFilter(entity, doc);
    if (!filter) return;
    await this.db().collection('counters').updateOne(filter, { $max: { seq: n } }, { upsert: true });
  }

  /** Give a local todo/milestone the next free number of its scope. */
  private async renumber(collection: string, entity: 'todo' | 'milestone', rival: mongo.WithId<ReplDoc>): Promise<void> {
    const db = this.db();
    const filter = this.counterFilter(entity, rival);
    if (!filter) throw new Error(`cannot renumber ${collection} ${idToHex(rival._id)}: no scope`);
    const scopeQuery: Record<string, unknown> = { number: { $type: 'number' } };
    if (filter.projectId != null) scopeQuery.projectId = filter.projectId;
    else scopeQuery.customerId = filter.customerId;
    const top = await db.collection<ReplDoc>(collection).find(scopeQuery).sort({ number: -1 }).limit(1).next();
    const maxNumber = typeof top?.number === 'number' ? top.number : 0;
    await db.collection('counters').updateOne(filter, { $max: { seq: maxNumber } }, { upsert: true });
    const counter = await db.collection('counters').findOneAndUpdate(
      filter,
      { $inc: { seq: 1 } },
      { upsert: true, returnDocument: 'after' },
    );
    const seq = typeof counter?.seq === 'number' ? counter.seq : maxNumber + 1;
    const projectHex = idToHex(filter.projectId);
    const { ObjectId } = await import('mongodb');
    const project = projectHex
      ? await db.collection<ReplDoc>('projects').findOne({ _id: new ObjectId(projectHex) })
      : null;
    const displayNumber = renumberedDisplay(entity, seq, project
      ? { name: project.name, todoNumberFormat: project.todoNumberFormat, milestoneNumberFormat: project.milestoneNumberFormat }
      : null);
    await db.collection<ReplDoc>(collection).updateOne(
      { _id: rival._id },
      { $set: { number: seq, displayNumber, updatedAt: new Date() } },
    );
    this.logger.log(
      `Replication: renumbered local ${collection} ${idToHex(rival._id)} ${String(rival.displayNumber ?? rival.number)} → ${displayNumber}`,
    );
  }
}
