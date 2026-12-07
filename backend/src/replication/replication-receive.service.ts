import { Injectable, Logger } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection } from 'mongoose';
import { isUnknownArray, asString, idToString } from '../common/tool-args';
import { SettingsService } from '../settings/settings.service';
import { MinioService } from '../minio/minio.service';
import { ReplicationInboundService } from './replication-inbound.service';
import { ReplicationPayload, REPL_INSTANCE_ID } from './replication.constants';
import { ReplDoc, errorMessage, isRecord } from './replication-narrow.helpers';
import { ENTITY_COLLECTION, EXPORT_COLLECTION, appendOnlyCollections } from './replication-collections';
import { compareLww } from './replication-log.helpers';


@Injectable()
export class ReplicationReceiveService {
  private readonly logger = new Logger(ReplicationReceiveService.name);
  /** LWW skips since process start (status line, M-41). */
  private lwwSkips = 0;

  getLwwSkipCount(): number {
    return this.lwwSkips;
  }

  constructor(
    @InjectConnection() private readonly connection: Connection,
    private settingsService: SettingsService,
    private minioService: MinioService,
    private inbound: ReplicationInboundService,
  ) {}

  /**
   * Apply one legacy change. Admission (direction, bootstrap, merge, alias
   * remap) and the clash-aware write are shared with the log engine
   * (`ReplicationInboundService`); LWW stays here between the two.
   *
   * Skip reasons now come from the scope rule (M-41): a project- or
   * customer-bound document is applied only if its container accepts inbound
   * replication here; an unknown container is bootstrapped only if the sender
   * pushes it; global documents (no project, no customer) never replicate.
   */
  async applyChange(payload: ReplicationPayload): Promise<{ applied: boolean; reason?: string }> {
    // Echo prevention
    const myId = await this.settingsService.get(REPL_INSTANCE_ID);
    if (myId && payload.sourceInstanceId === myId) {
      return { applied: false, reason: 'Same instance — skipped' };
    }

    const collection = ENTITY_COLLECTION[payload.event.entity];
    if (!collection) {
      return { applied: false, reason: `Unknown entity type: ${payload.event.entity}` };
    }

    const db = this.connection.db;
    if (!db) {
      return { applied: false, reason: 'Database not available' };
    }

    const batch = await this.inbound.beginBatch();
    const admission = await this.inbound.admit(batch, {
      collection,
      documentId: payload.event.entityId,
      op: payload.event.action === 'deleted' ? 'delete' : 'upsert',
      document: payload.document ? { ...payload.document } : null,
      peerInstanceId: payload.sourceInstanceId ?? null,
    });
    if (!admission.ok) {
      this.logger.debug(
        `Skipped replication apply (${payload.event.entity}/${payload.event.entityId}): ${admission.reason}`,
      );
      return { applied: false, reason: admission.reason };
    }

    const { ObjectId } = await import('mongodb');
    // Explicit TSchema: otherwise every field of a read document is `any` —
    // right at the border to another instance.
    const coll = db.collection<ReplDoc>(collection);
    const oid = new ObjectId(admission.documentId);
    const tieBreak = { localInstanceId: myId, incomingInstanceId: payload.sourceInstanceId };

    try {
      if (payload.event.action === 'deleted') {
        // LWW for deletes too (H-33): a late or re-delivered delete must not
        // remove a locally newer version. Compared against the sender's delete
        // time (`payload.timestamp`; for queue entries their createdAt).
        const localForDelete = await coll.findOne({ _id: oid }, { projection: { updatedAt: 1, storageKey: 1 } });
        const localMs = localForDelete ? this.parseTimestamp(localForDelete.updatedAt)?.getTime() ?? null : null;
        const deletedAtMs = this.parseTimestamp(payload.timestamp)?.getTime() ?? null;
        if (compareLww(localMs, deletedAtMs, tieBreak) === 'skip') {
          this.logger.debug(
            `LWW skipped delete: local ${payload.event.entity}/${admission.documentId} is newer than the delete`,
          );
          this.lwwSkips++;
          return { applied: false, reason: 'LWW: local version is newer than delete' };
        }
        await coll.deleteOne({ _id: oid });

        // Attachments: also remove the object. The storage key comes from the
        // payload or, if absent, from the local document read above.
        if (payload.event.entity === 'attachment' && this.minioService.isEnabled()) {
          const storageKey = asString(payload.document?.storageKey) ?? asString(localForDelete?.storageKey);
          if (storageKey) {
            await this.minioService.removeObject(storageKey).catch((err: unknown) =>
              this.logger.warn(`MinIO delete failed: ${errorMessage(err)}`),
            );
          }
        }

        this.logger.debug(`Replicated delete: ${payload.event.entity}/${admission.documentId}`);
        return { applied: true };
      }

      const incomingDoc = admission.document;
      if (!incomingDoc) {
        return { applied: false, reason: 'No document in payload for create/update' };
      }

      // T-89: Last-Write-Wins against the local updatedAt. Either side without
      // a timestamp → apply (better to overwrite an undated doc than to lose
      // an update).
      const incomingTs = this.parseTimestamp(incomingDoc.updatedAt);
      if (incomingTs) {
        const local = await coll.findOne({ _id: oid }, { projection: { updatedAt: 1 } });
        const localTs = local ? this.parseTimestamp(local.updatedAt) : null;
        // Same tie-break as the log engine, otherwise two peers with equal
        // updatedAt swap their contents (H-34).
        if (compareLww(localTs?.getTime() ?? null, incomingTs.getTime(), tieBreak) === 'skip') {
          this.logger.debug(
            `LWW skipped: local ${payload.event.entity}/${admission.documentId} is newer or wins the tie`,
          );
          this.lwwSkips++;
          return { applied: false, reason: 'LWW: local version is newer' };
        }
      }

      let doc: Record<string, unknown> = { ...incomingDoc };
      delete doc._id;
      // T-510: references (projectId, customerId, todoId …), dates and
      // numbers through the collection's schema.
      doc = this.inbound.castDocument(collection, doc);
      this.normalizeTimestamps(doc);

      const written = await this.inbound.write(collection, admission.documentId, doc);
      if (written.outcome !== 'applied') return { applied: false, reason: written.reason };

      // Attachments: also write the binary to MinIO
      if (payload.event.entity === 'attachment' && payload.attachmentData && this.minioService.isEnabled()) {
        const buffer = Buffer.from(payload.attachmentData.base64, 'base64');
        await this.minioService.putObject(
          payload.attachmentData.storageKey,
          buffer,
          payload.attachmentData.mimeType,
        );
      }

      this.logger.debug(`Replicated ${payload.event.action}: ${payload.event.entity}/${admission.documentId}`);
      return { applied: true };
    } catch (err) {
      this.logger.error(`Replication apply failed: ${errorMessage(err)}`);
      return { applied: false, reason: errorMessage(err) };
    }
  }

  /**
   * Parse a Mongo `updatedAt` value into a Date. Mongo serializes dates as
   * ISO strings over JSON; if a Date object slips through, we accept it too.
   * Returns null on missing/unparseable values so the caller can decide to
   * default to "apply" rather than crashing the replication pipeline.
   */
  private parseTimestamp(value: unknown): Date | null {
    if (!value) return null;
    if (value instanceof Date) return value;
    if (typeof value === 'string' || typeof value === 'number') {
      const d = new Date(value);
      return isNaN(d.getTime()) ? null : d;
    }
    return null;
  }

  /**
   * Mutate in place: convert ISO-string timestamps (from JSON transport) back
   * to real Date objects. Without this, BSON type comparison breaks the pull
   * endpoint's `updatedAt: { $gt: Date }` filter — strings never compare as
   * greater-than dates, so all replicated children become invisible to pull.
   */
  private normalizeTimestamps(doc: Record<string, unknown>): void {
    for (const field of ['createdAt', 'updatedAt', 'timestamp', 'expiresAt', 'lastUsedAt']) {
      const v = doc[field];
      if (typeof v === 'string') {
        const d = new Date(v);
        if (!isNaN(d.getTime())) doc[field] = d;
      }
    }
  }

  /**
   * Apply a full sync export of one project or customer: upsert every
   * document through the shared admission (scope, bootstrap, merge) with LWW.
   * Roots come first in EXPORT_COLLECTION order, so a container is admitted
   * before its members. Unknown export keys are skipped (newer sender).
   */
  async applyFullSync(
    projectExport: Record<string, unknown>,
  ): Promise<{ entities: number; errors: number; skipped: number }> {
    const db = this.connection.db;
    if (!db) return { entities: 0, errors: 0, skipped: 0 };

    const { ObjectId } = await import('mongodb');
    let entities = 0;
    let errors = 0;
    let skipped = 0;

    // Collections without an `updatedAt` field (append-only) — always upsert.
    const lwwExempt = appendOnlyCollections();
    // Tie-break as in applyChange (H-34). Older senders omit the field → old
    // behaviour (apply on a tie).
    const tieBreak = {
      localInstanceId: await this.settingsService.get(REPL_INSTANCE_ID),
      incomingInstanceId: asString(projectExport._sourceInstanceId),
    };
    const batch = await this.inbound.beginBatch();

    for (const [key, collectionName] of Object.entries(EXPORT_COLLECTION)) {
      const data = projectExport[key];
      if (!data) continue;

      const coll = db.collection<ReplDoc>(collectionName);
      const docs: unknown[] = isUnknownArray(data) ? data : [data];

      for (const rawDoc of docs) {
        try {
          // Unchanged from before: `null` stays loud (errors++), a primitive
          // or a document without `_id` is skipped silently.
          if (rawDoc == null) throw new Error('null document in full-sync export');
          if (!isRecord(rawDoc)) continue;
          const rawId = rawDoc._id;
          if (!rawId) continue;
          const id = idToString(rawId);
          if (!id) throw new Error('unusable _id in full-sync document');

          const incoming: Record<string, unknown> = { ...rawDoc };
          // Sender transport field: the binary goes to MinIO below, never
          // into the Mongo document (up to 10 MB per attachment, every run).
          const binaryBase64 = incoming._binaryBase64;
          delete incoming._binaryBase64;

          const admission = await this.inbound.admit(batch, {
            collection: collectionName,
            documentId: id,
            op: 'upsert',
            document: incoming,
            peerInstanceId: tieBreak.incomingInstanceId ?? null,
          });
          if (!admission.ok || !admission.document) {
            skipped++;
            continue;
          }

          let cleanDoc: Record<string, unknown> = { ...admission.document };
          delete cleanDoc._id;
          cleanDoc = this.inbound.castDocument(collectionName, cleanDoc);
          this.normalizeTimestamps(cleanDoc);

          // LWW: a stale snapshot must not overwrite a newer local edit.
          const docObjectId = new ObjectId(admission.documentId);
          if (!lwwExempt.has(collectionName)) {
            const incomingTs = this.parseTimestamp(cleanDoc.updatedAt);
            if (incomingTs) {
              const local = await coll.findOne({ _id: docObjectId }, { projection: { updatedAt: 1 } });
              const localTs = local ? this.parseTimestamp(local.updatedAt) : null;
              if (compareLww(localTs?.getTime() ?? null, incomingTs.getTime(), tieBreak) === 'skip') {
                this.lwwSkips++;
                skipped++;
                continue;
              }
            }
          }

          const written = await this.inbound.write(collectionName, admission.documentId, cleanDoc);
          if (written.outcome !== 'applied') {
            skipped++;
            continue;
          }
          entities++;

          // Attachment binary. A present but non-string `_binaryBase64` (or a
          // missing storageKey) throws → errors++ with a warning.
          if (key === 'attachments' && binaryBase64 && this.minioService.isEnabled()) {
            const base64 = asString(binaryBase64);
            const storageKey = asString(cleanDoc.storageKey);
            if (!base64) throw new Error('attachment _binaryBase64 is not a string');
            if (!storageKey) throw new Error('attachment has no storageKey');
            await this.minioService.putObject(
              storageKey,
              Buffer.from(base64, 'base64'),
              asString(cleanDoc.mimeType) || 'application/octet-stream',
            );
          }
        } catch (err) {
          this.logger.warn(`Full sync upsert failed: ${errorMessage(err)}`);
          errors++;
        }
      }
    }

    return { entities, errors, skipped };
  }
}
