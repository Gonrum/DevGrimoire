import { Injectable, Logger } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { Connection, Model } from 'mongoose';
import { randomUUID } from 'crypto';
import { SettingsService } from '../settings/settings.service';
import { ReplicationLog, ReplicationLogDocument } from './schemas/replication-log.schema';
import { ReplicationCounterService } from './replication-counter.service';
import { ReplicationLogMutex } from './replication-log-mutex';
import { REPLICATED_COLLECTIONS, rootCollection } from './replication-collections';
import { ContainerKind } from './replication-merge.helpers';
import { extractRefs, idToHex } from './replication-scope.helpers';
import { toMs } from './replication-sync.helpers';
import { ReplDoc, errorMessage } from './replication-narrow.helpers';
import { REPL_INSTANCE_ID, REPL_ENGINE } from './replication.constants';
import { resolveEngine } from './replication-engine.helpers';
import { ReplicationFullSyncService } from './replication-full-sync.service';

/** Log entries written per insertMany. */
const BACKFILL_CHUNK = 200;

export interface BackfillResult {
  kind: ContainerKind;
  id: string;
  entries: number;
}

/**
 * Log-engine backfill (M-41, T-368).
 *
 * The change-stream log only holds changes since the watcher started, and GC
 * prunes it after the retention window. A project or customer that becomes
 * replicable later (direction switched on, imported from the peer, or merged
 * with a namesake) would therefore only ship its FUTURE changes — the existing
 * documents never reach the other side. The legacy engine solves that with a
 * full sync; this is the log engine's equivalent.
 *
 * It appends the container and every document that references it as fresh
 * local-origin `upsert` entries. The normal push/pull then carries them, with
 * the usual opt-in filter (only what the scope allows actually leaves) and LWW
 * on the receiver (a stale snapshot never overwrites a newer document).
 * Re-running it is harmless: the receiver sees identical content.
 */
@Injectable()
export class ReplicationBackfillService {
  private readonly logger = new Logger(ReplicationBackfillService.name);

  constructor(
    @InjectConnection() private readonly connection: Connection,
    @InjectModel(ReplicationLog.name) private logModel: Model<ReplicationLogDocument>,
    private counter: ReplicationCounterService,
    private settingsService: SettingsService,
    private logMutex: ReplicationLogMutex,
    private fullSync: ReplicationFullSyncService,
  ) {}

  private async selfInstanceId(): Promise<string> {
    let id = await this.settingsService.get(REPL_INSTANCE_ID);
    if (!id) {
      id = randomUUID();
      await this.settingsService.set(REPL_INSTANCE_ID, id);
    }
    return id;
  }

  /** Filter for documents of one collection that belong to the container. */
  private memberFilter(kind: ContainerKind, oid: unknown, hex: string): Record<string, unknown> {
    const ids = { $in: [oid, hex] };
    if (kind === 'customer') return { customerId: ids };
    return { $or: [{ projectId: ids }, { projectIds: ids }, { 'scope.projectIds': ids }] };
  }

  /**
   * Re-send a container's current state with whatever engine is active:
   * log → backfill into the log; legacy → a full sync of that one container
   * (fire-and-forget, it posts to the peer and may take a while).
   */
  async refresh(kind: ContainerKind, id: string): Promise<{ engine: 'log' | 'legacy'; entries?: number }> {
    const engine = resolveEngine(await this.settingsService.get(REPL_ENGINE));
    if (engine === 'log') {
      const res = await this.backfill(kind, id);
      return { engine, entries: res.entries };
    }
    this.fullSync.runFullSync({ kind, id }).catch((err: unknown) => {
      this.logger.warn(`Full sync of ${kind} ${id} failed: ${errorMessage(err)}`);
    });
    return { engine };
  }

  async backfill(kind: ContainerKind, id: string): Promise<BackfillResult> {
    const db = this.connection.db;
    const { ObjectId } = await import('mongodb');
    if (!db || !ObjectId.isValid(id)) return { kind, id, entries: 0 };
    const oid = new ObjectId(id);
    const origin = await this.selfInstanceId();
    const runId = randomUUID();
    let entries = 0;
    let buffer: Record<string, unknown>[] = [];

    // Sequence numbers are reserved per chunk, in the order entries were
    // collected, so the container keeps the lowest seq of the run.
    const flush = async (): Promise<void> => {
      if (buffer.length === 0) return;
      const docs = buffer;
      buffer = [];
      await this.logMutex.runExclusive(async () => {
        const first = await this.counter.reserve(docs.length);
        docs.forEach((d, i) => { d.seq = first + i; });
        await this.logModel.insertMany(docs, { ordered: true });
      });
      entries += docs.length;
    };

    const add = async (collection: string, doc: ReplDoc): Promise<void> => {
      const documentId = idToHex(doc._id);
      if (!documentId) return;
      const refs = extractRefs(collection, documentId, doc);
      buffer.push({
        seq: 0, // assigned in flush()
        eventId: `backfill:${runId}:${collection}:${documentId}`,
        op: 'upsert',
        collection,
        documentId,
        projectId: refs.projectId,
        projectIds: refs.projectIds,
        customerId: refs.customerId,
        document: doc,
        updatedAtMs: toMs(doc.updatedAt),
        deletedAtMs: null,
        originInstanceId: origin,
      });
      if (buffer.length >= BACKFILL_CHUNK) await flush();
    };

    try {
      // The container first, so a receiver bootstraps it before its members.
      const root = await db.collection<ReplDoc>(rootCollection(kind)).findOne({ _id: oid });
      if (!root) return { kind, id, entries: 0 };
      await add(rootCollection(kind), root);

      for (const entry of REPLICATED_COLLECTIONS) {
        if (entry.root) continue;
        const cursor = db.collection<ReplDoc>(entry.collection).find(this.memberFilter(kind, oid, id));
        for await (const doc of cursor) await add(entry.collection, doc);
      }
      await flush();
    } catch (err) {
      this.logger.error(`Backfill ${kind}/${id} failed after ${entries} entries: ${errorMessage(err)}`);
      throw err;
    }
    this.logger.log(`Backfill ${kind}/${id}: ${entries} log entries appended`);
    return { kind, id, entries };
  }
}
