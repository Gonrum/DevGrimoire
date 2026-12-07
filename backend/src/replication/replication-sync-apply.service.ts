import { Injectable, Logger } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { Connection, Model } from 'mongoose';
import { SettingsService } from '../settings/settings.service';
import { ReplicationInboundService, InboundBatch } from './replication-inbound.service';
import { ReplicationApplied, ReplicationAppliedDocument } from './schemas/replication-applied.schema';
import { isReplicatedCollection } from './replication-collections';
import { compareLww, makeAppliedKey } from './replication-log.helpers';
import { toMs } from './replication-sync.helpers';
import { SyncLogEntry, SyncEntryResult } from './replication-sync.types';
import { REPL_INSTANCE_ID } from './replication.constants';
import { ReplDoc, errorMessage, isRecord } from './replication-narrow.helpers';
import { isUnknownArray } from '../common/tool-args';

/** ObjectId-typed fields that arrive as strings over JSON and must be cast
 *  back. Kept as a first pass for collections without a registered model; the
 *  schema cast (`castDocument`) handles the rest. */
// `changelogId` (M-50): fehlte, Milestones kamen beim Peer mit String-Id an —
// live 205 von 299 Milestones. Die Eindeutigkeitsprüfung „ein Changelog pro
// Milestone" fragt per ObjectId und fand diese Werte nie.
const OBJECTID_FIELDS = ['projectId', 'customerId', 'milestoneId', 'entityId', 'topicId', 'lastRunId', 'ownerUserId', 'changelogId'];

@Injectable()
export class ReplicationSyncApplyService {
  private readonly logger = new Logger(ReplicationSyncApplyService.name);
  private selfInstanceId: string | null = null;
  /** LWW skips since process start (status line, M-41). */
  private lwwSkips = 0;

  constructor(
    @InjectConnection() private readonly connection: Connection,
    @InjectModel(ReplicationApplied.name) private appliedModel: Model<ReplicationAppliedDocument>,
    private settingsService: SettingsService,
    private inbound: ReplicationInboundService,
  ) {}

  getLwwSkipCount(): number {
    return this.lwwSkips;
  }

  private async getSelfInstanceId(): Promise<string | null> {
    if (this.selfInstanceId) return this.selfInstanceId;
    this.selfInstanceId = await this.settingsService.get(REPL_INSTANCE_ID);
    return this.selfInstanceId;
  }

  /** Scope state for a run of entries (one push batch / pull page). */
  beginBatch(): Promise<InboundBatch> {
    return this.inbound.beginBatch();
  }

  /**
   * Apply one log entry. `batch` should span the entries of one push batch or
   * pull page, so a container bootstrapped by an earlier entry admits its
   * members in the same batch; without it a fresh scope snapshot is loaded.
   */
  async applyEntry(entry: SyncLogEntry, batch?: InboundBatch): Promise<SyncEntryResult> {
    const seq = entry.seq;

    // Defensive echo guard (the server already filters origin==self out, but a
    // misconfigured peer could still send it).
    const self = await this.getSelfInstanceId();
    if (self && entry.originInstanceId === self) {
      return { seq, applied: false, outcome: 'skipped_echo', reason: 'own origin — skipped' };
    }
    if (!isReplicatedCollection(entry.collection)) {
      return { seq, applied: false, outcome: 'skipped_notreplicated', reason: `not a replicated collection: ${entry.collection}` };
    }

    const db = this.connection.db;
    if (!db) return { seq, applied: false, outcome: 'error_transient', reason: 'db unavailable' };

    try {
      const inboundBatch = batch ?? (await this.inbound.beginBatch());
      const admission = await this.inbound.admit(inboundBatch, {
        collection: entry.collection,
        documentId: entry.documentId,
        op: entry.op,
        document: entry.document ? { ...entry.document } : null,
        peerInstanceId: entry.originInstanceId,
      });
      if (!admission.ok) return { seq, applied: false, outcome: admission.outcome, reason: admission.reason };

      const { ObjectId } = await import('mongodb');
      // Explicit TSchema: otherwise every field of the read document is `any`
      // — here, at the apply border to another instance, the worst place.
      const coll = db.collection<ReplDoc>(entry.collection);
      const oid = new ObjectId(admission.documentId);

      // LWW: read the local doc's updatedAt once.
      const local = await coll.findOne({ _id: oid }, { projection: { updatedAt: 1 } });
      const localMs = local ? toMs(local.updatedAt) : null;
      const tieBreak = { localInstanceId: self, incomingInstanceId: entry.originInstanceId };

      if (entry.op === 'delete') {
        if (compareLww(localMs, entry.deletedAtMs, tieBreak) === 'skip') {
          this.lwwSkips++;
          return { seq, applied: false, outcome: 'skipped_lww', reason: 'LWW: local newer than delete' };
        }
        await coll.deleteOne({ _id: oid });
        return { seq, applied: true, outcome: 'applied' };
      }

      if (!admission.document) return { seq, applied: false, outcome: 'skipped_invalid', reason: 'no document for upsert' };
      if (compareLww(localMs, entry.updatedAtMs, tieBreak) === 'skip') {
        this.lwwSkips++;
        return { seq, applied: false, outcome: 'skipped_lww', reason: 'LWW: local newer' };
      }

      // Origin tagging: write the applied-record BEFORE the upsert so the local
      // change stream tags the re-emitted log entry with the REMOTE origin
      // (→ filtered from push-back). Keyed by collection:_id:updatedAtMs.
      if (entry.updatedAtMs != null) {
        const appliedKey = makeAppliedKey(entry.collection, admission.documentId, entry.updatedAtMs);
        await this.appliedModel.updateOne(
          { appliedKey },
          { $set: { appliedKey, originInstanceId: entry.originInstanceId } },
          { upsert: true },
        );
      }

      let doc: Record<string, unknown> = { ...admission.document };
      delete doc._id;
      // ObjectId ref fields arrive as strings over JSON — cast them back so BSON
      // comparisons + unique indexes work on the receiver. Unparseable values
      // (and non-strings) are left untouched.
      const toOid = (v: unknown): unknown => {
        if (typeof v !== 'string') return v;
        try { return new ObjectId(v); } catch { return v; }
      };
      for (const f of OBJECTID_FIELDS) {
        if (typeof doc[f] === 'string') doc[f] = toOid(doc[f]);
      }
      // `isUnknownArray` instead of `Array.isArray`: the latter narrows
      // `unknown` to `any[]`. Arrays keep their length.
      if (isUnknownArray(doc.blockedBy)) doc.blockedBy = doc.blockedBy.map(toOid);
      if (isUnknownArray(doc.projectIds)) doc.projectIds = doc.projectIds.map(toOid);
      // ResearchTopic nests its ObjectId ref arrays under `scope`.
      const scope = doc.scope;
      if (isRecord(scope) && !Array.isArray(scope)) {
        for (const f of ['projectIds', 'customerIds']) {
          const nested = scope[f];
          if (isUnknownArray(nested)) scope[f] = nested.map(toOid);
        }
      }
      // M-41: the remaining references (todoId, environmentIds, …) via schema.
      doc = this.inbound.castDocument(entry.collection, doc);
      this.normalizeTimestamps(doc);

      const written = await this.inbound.write(entry.collection, admission.documentId, doc);
      if (written.outcome !== 'applied') {
        return { seq, applied: false, outcome: written.outcome, reason: written.reason };
      }
      return { seq, applied: true, outcome: 'applied' };
    } catch (err) {
      this.logger.error(`Sync apply failed (${entry.collection}/${entry.documentId}): ${errorMessage(err)}`);
      return { seq, applied: false, outcome: 'error_transient', reason: errorMessage(err) };
    }
  }

  /** Convert ISO-string timestamps (JSON transport) back to Date so BSON
   *  comparisons and the change-stream updatedAtMs round-trip correctly. */
  private normalizeTimestamps(doc: Record<string, unknown>): void {
    for (const field of ['createdAt', 'updatedAt', 'timestamp', 'expiresAt', 'lastUsedAt', 'lastAttempt']) {
      const v = doc[field];
      if (typeof v === 'string') {
        const d = new Date(v);
        if (!Number.isNaN(d.getTime())) doc[field] = d;
      }
    }
  }
}
