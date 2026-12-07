import { Injectable, Logger } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { Connection, Model } from 'mongoose';
import { ReplicationMerge, ReplicationMergeDocument } from './schemas/replication-merge.schema';
import { REPLICATED_COLLECTIONS, rootCollection } from './replication-collections';
import {
  CONTAINER_REF_FIELDS,
  ContainerKind,
  businessKeyRegex,
  isRekeyExempt,
  normalizeBusinessKey,
  pickWinner,
} from './replication-merge.helpers';
import { allowsFlow, resolveDirection } from './replication-direction.helpers';
import { idToHex } from './replication-scope.helpers';
import { ReplDoc, errorMessage, isRecord } from './replication-narrow.helpers';
import { isUnknownArray } from '../common/tool-args';

export type MergeDecision =
  | { action: 'none' }
  /** A namesake exists but is not opted in for inbound: refuse the incoming one. */
  | { action: 'conflict'; localId: string; reason: string }
  /** The local namesake won; the incoming id is now an alias of it. */
  | { action: 'kept-local'; localId: string }
  /** The local namesake was moved to the incoming id; apply on that id. */
  | { action: 'rekeyed'; localId: string };

export interface MergeRow {
  kind: string;
  action: string;
  fromId: string;
  toId: string;
  name: string;
  reason: string;
  createdAt?: Date;
}

/**
 * Business-key merge of customers and projects (M-41, T-368). See
 * `replication-merge.helpers.ts` for the rule; this service applies it.
 *
 * Aliases are few (one per merge) and read on every inbound entry, so they
 * are cached in memory and reloaded after each write.
 */
@Injectable()
export class ReplicationMergeService {
  private readonly logger = new Logger(ReplicationMergeService.name);
  private aliases: Map<string, string> | null = null;

  constructor(
    @InjectConnection() private readonly connection: Connection,
    @InjectModel(ReplicationMerge.name) private mergeModel: Model<ReplicationMergeDocument>,
  ) {}

  private aliasKey(kind: ContainerKind, id: string): string {
    return `${kind}:${id.toLowerCase()}`;
  }

  private async aliasMap(): Promise<Map<string, string>> {
    if (this.aliases) return this.aliases;
    const rows = await this.mergeModel.find({ alias: true }).lean().exec();
    const map = new Map<string, string>();
    for (const r of rows) {
      if (r.kind === 'project' || r.kind === 'customer') map.set(this.aliasKey(r.kind, r.fromId), r.toId);
    }
    this.aliases = map;
    return map;
  }

  /** Follow the alias chain (bounded) to the surviving id. */
  async resolveAlias(kind: ContainerKind, id: string): Promise<string> {
    const map = await this.aliasMap();
    let current = id;
    for (let i = 0; i < 8; i++) {
      const next = map.get(this.aliasKey(kind, current));
      if (!next || next === current) return current;
      current = next;
    }
    return current;
  }

  /**
   * Rewrite the container references of an incoming document through the
   * alias table, in place. Values keep their form (string stays string, the
   * ObjectId cast happens later in the apply path).
   */
  async remapDocument(doc: Record<string, unknown>): Promise<void> {
    const map = await this.aliasMap();
    if (map.size === 0) return;
    const remap = async (kind: ContainerKind, v: unknown): Promise<unknown> => {
      const hex = idToHex(v);
      if (!hex) return v;
      const target = await this.resolveAlias(kind, hex);
      return target === hex ? v : target;
    };
    const remapList = async (kind: ContainerKind, v: unknown): Promise<unknown> => {
      if (!isUnknownArray(v)) return v;
      const out: unknown[] = [];
      for (const item of v) out.push(await remap(kind, item));
      return out;
    };
    if (doc.projectId != null) doc.projectId = await remap('project', doc.projectId);
    if (doc.customerId != null) doc.customerId = await remap('customer', doc.customerId);
    if (doc.projectIds != null) doc.projectIds = await remapList('project', doc.projectIds);
    const scope = doc.scope;
    if (isRecord(scope) && !Array.isArray(scope)) {
      if (scope.projectIds != null) scope.projectIds = await remapList('project', scope.projectIds);
      if (scope.customerIds != null) scope.customerIds = await remapList('customer', scope.customerIds);
    }
  }

  /**
   * Decide what happens to an incoming container whose id is unknown here.
   * Performs the re-key when the incoming id wins.
   */
  async resolveIncoming(
    kind: ContainerKind,
    incomingId: string,
    incomingDoc: Record<string, unknown>,
    peerInstanceId: string | null,
  ): Promise<MergeDecision> {
    const db = this.connection.db;
    if (!db) return { action: 'none' };
    const field = REPLICATED_COLLECTIONS.find((c) => c.root === kind)?.businessKeyField ?? 'name';
    const key = normalizeBusinessKey(incomingDoc[field]);
    if (!key) return { action: 'none' };
    const { ObjectId } = await import('mongodb');
    if (!ObjectId.isValid(incomingId)) return { action: 'none' };

    const local = await db
      .collection<ReplDoc>(rootCollection(kind))
      .findOne(
        { [field]: businessKeyRegex(key), _id: { $ne: new ObjectId(incomingId) } },
        { projection: { _id: 1, [field]: 1, replicationConfig: 1 } },
      );
    if (!local) return { action: 'none' };
    const localId = idToHex(local._id);
    if (!localId) return { action: 'none' };
    const name = typeof local[field] === 'string' ? local[field] : key;

    if (!allowsFlow(resolveDirection(local.replicationConfig), 'inbound')) {
      const reason = `local ${kind} "${name}" (${localId}) has the same name but does not accept inbound replication`;
      await this.record(kind, 'conflict', incomingId, localId, false, name, reason, peerInstanceId);
      this.logger.warn(`Merge refused: ${reason}`);
      return { action: 'conflict', localId, reason };
    }

    if (pickWinner(localId, incomingId) === localId) {
      await this.record(kind, 'kept-local', incomingId, localId, true, name, 'local id is smaller', peerInstanceId);
      this.logger.log(`Merged ${kind} "${name}": kept local ${localId}, ${incomingId} is an alias`);
      return { action: 'kept-local', localId };
    }

    await this.rekey(kind, localId, incomingId);
    await this.record(kind, 'rekeyed', localId, incomingId, true, name, 'incoming id is smaller', peerInstanceId);
    this.logger.log(`Merged ${kind} "${name}": local ${localId} re-keyed to ${incomingId}`);
    return { action: 'rekeyed', localId };
  }

  /**
   * Move a local container to a new id and rewrite every reference to it,
   * atomically. Nothing references `winnerId` locally yet (it was unknown
   * here), so the rewrite cannot collide on unique indexes.
   */
  async rekey(kind: ContainerKind, loserId: string, winnerId: string): Promise<void> {
    const db = this.connection.db;
    if (!db) throw new Error('database not available');
    const { ObjectId } = await import('mongodb');
    const loserOid = new ObjectId(loserId);
    const winnerOid = new ObjectId(winnerId);
    const loserForms = [loserOid, loserId];
    const collections = (await db.listCollections({}, { nameOnly: true }).toArray())
      .map((c) => c.name)
      .filter((n) => !isRekeyExempt(n));
    const root = rootCollection(kind);

    const session = this.connection.getClient().startSession();
    try {
      await session.withTransaction(async () => {
        const doc = await db.collection<ReplDoc>(root).findOne({ _id: loserOid }, { session });
        if (!doc) throw new Error(`${kind} ${loserId} vanished before re-key`);
        await db.collection<ReplDoc>(root).deleteOne({ _id: loserOid }, { session });
        const moved = { ...doc, _id: winnerOid };
        await db.collection<ReplDoc>(root).insertOne(moved, { session });

        for (const name of collections) {
          const coll = db.collection<ReplDoc>(name);
          for (const field of CONTAINER_REF_FIELDS[kind]) {
            // Scalars (stored as ObjectId or, in old data, as string).
            await coll.updateMany(
              { $and: [{ [field]: { $in: loserForms } }, { [field]: { $not: { $type: 'array' } } }] },
              { $set: { [field]: winnerOid } },
              { session },
            );
            // Arrays: replace the matching elements only.
            await coll.updateMany(
              { [field]: { $elemMatch: { $in: loserForms } } },
              { $set: { [`${field}.$[el]`]: winnerOid } },
              { session, arrayFilters: [{ el: { $in: loserForms } }] },
            );
          }
        }
      });
    } catch (err) {
      this.logger.error(`Re-key ${kind} ${loserId} → ${winnerId} failed: ${errorMessage(err)}`);
      throw err;
    } finally {
      await session.endSession();
    }
  }

  private async record(
    kind: ContainerKind,
    action: 'rekeyed' | 'kept-local' | 'conflict',
    fromId: string,
    toId: string,
    alias: boolean,
    name: string,
    reason: string,
    peerInstanceId: string | null,
  ): Promise<void> {
    if (alias) {
      await this.mergeModel.updateOne(
        { kind, fromId, alias: true },
        { $set: { action, toId, name, reason, peerInstanceId } },
        { upsert: true },
      );
      this.aliases = null;
    } else {
      await this.mergeModel.create({ kind, action, fromId, toId, alias, name, reason, peerInstanceId });
    }
  }

  /** Recent merge decisions for the status UI. */
  async listRecent(limit = 50): Promise<MergeRow[]> {
    const rows = await this.mergeModel.find().sort({ createdAt: -1 }).limit(limit).lean().exec();
    return rows.map((r) => ({
      kind: r.kind, action: r.action, fromId: r.fromId, toId: r.toId,
      name: r.name, reason: r.reason, createdAt: r.createdAt,
    }));
  }
}
