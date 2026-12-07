import { Injectable, Logger } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection, mongo } from 'mongoose';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { HttpService } from '@nestjs/axios';
import { firstValueFrom } from 'rxjs';
import { REPLICATION_STATUS_CHANGED } from '../events/project-event';
import { SettingsService } from '../settings/settings.service';
import { MinioService } from '../minio/minio.service';
import {
  REPL_ROLE, REPL_SLAVE_URL, REPL_SLAVE_API_KEY,
  REPL_PEER_URL, REPL_PEER_API_KEY,
  REPL_LAST_FULL_SYNC,
  REPL_INSTANCE_ID,
  PUSHING_ROLES,
} from './replication.constants';
import {
  ReplDoc, asCount, asReplicationRole, chunkToBuffer, errorMessage,
} from './replication-narrow.helpers';
import { idToString } from '../common/tool-args';
import { EXPORT_COLLECTION, rootCollection } from './replication-collections';
import { directionFilter } from './replication-direction.helpers';
import { ScopeSnapshot, extractRefs, isRefsAllowed } from './replication-scope.helpers';
import { ContainerKind } from './replication-merge.helpers';
import { ReplicationScopeService } from './replication-scope.service';

/** Was die Gegenstelle auf einen Full-Sync-Post antwortet. Die Felder sind
 *  bewusst `unknown`: eine ältere/andere Version darf hier alles schicken, und
 *  `asCount()` entscheidet zur Laufzeit, was als Zahl zählt. */
interface FullSyncAck {
  entities?: unknown;
  errors?: unknown;
  skipped?: unknown;
}


@Injectable()
export class ReplicationFullSyncService {
  private readonly logger = new Logger(ReplicationFullSyncService.name);
  private syncing = false;

  constructor(
    @InjectConnection() private readonly connection: Connection,
    private settingsService: SettingsService,
    private minioService: MinioService,
    private httpService: HttpService,
    private eventEmitter: EventEmitter2,
    private scope: ReplicationScopeService,
  ) {}

  /**
   * Run full sync from master→slave or peer→peer.
   *
   * Every project and customer whose direction allows OUTBOUND here is
   * exported (M-41; before: `replicationConfig.enabled`). `only` narrows to
   * one container — a bare string is a project id (the per-project "Sync now"
   * button). A container that does not allow outbound is never sent, even
   * when named explicitly. Each document in an export is additionally checked
   * against the scope rule, so e.g. a customer↔project link only leaves when
   * both ends may.
   */
  async runFullSync(
    only?: string | { kind: ContainerKind; id: string },
  ): Promise<{ projects: number; customers: number; entities: number; errors: number; skipped: number }> {
    const empty = { projects: 0, customers: 0, entities: 0, errors: 0, skipped: 0 };
    const role = asReplicationRole(await this.settingsService.get(REPL_ROLE));
    if (!role || !PUSHING_ROLES.has(role)) return empty;
    if (this.syncing) {
      this.logger.warn('Full sync already in progress');
      return empty;
    }

    const target = typeof only === 'string' ? { kind: 'project' as const, id: only } : only;
    const peerUrl = role === 'peer'
      ? await this.settingsService.get(REPL_PEER_URL)
      : await this.settingsService.get(REPL_SLAVE_URL);
    const apiKey = role === 'peer'
      ? await this.settingsService.get(REPL_PEER_API_KEY)
      : await this.settingsService.get(REPL_SLAVE_API_KEY);
    const db = this.connection.db;
    if (!peerUrl || !db) return empty;

    this.syncing = true;
    this.logger.log('Starting full sync...');
    const totals = { ...empty };

    try {
      const { ObjectId } = await import('mongodb');
      if (target && !ObjectId.isValid(target.id)) {
        this.logger.warn(`runFullSync: invalid ${target.kind} id "${target.id}", ignoring`);
        return empty;
      }
      const snapshot = await this.scope.snapshot();
      const sourceInstanceId = await this.settingsService.get(REPL_INSTANCE_ID);

      for (const kind of ['project', 'customer'] as const) {
        if (target && target.kind !== kind) continue;
        const filter: mongo.Filter<ReplDoc> = { ...directionFilter('outbound') };
        if (target) filter._id = new ObjectId(target.id);
        const containers = await db.collection<ReplDoc>(rootCollection(kind)).find(filter).toArray();

        for (const container of containers) {
          // `_id` is always set on a stored document; the check only guards
          // against `new ObjectId(undefined)`, which would mint a NEW id and
          // export the wrong container.
          const idStr = idToString(container._id);
          if (!idStr) {
            this.logger.warn(`runFullSync: ${kind} without usable _id — skipped`);
            totals.errors++;
            continue;
          }
          const exportData = await this.buildExport(db, kind, container, idStr, snapshot, sourceInstanceId);
          try {
            const result = await firstValueFrom(
              this.httpService.post<FullSyncAck>(`${peerUrl}/api/replication/full-sync`, exportData, {
                headers: {
                  'Content-Type': 'application/json',
                  ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
                },
                timeout: 120000,
                maxContentLength: 500 * 1024 * 1024,
                maxBodyLength: 500 * 1024 * 1024,
              }),
            );
            // `asCount` instead of `|| 0`: a stringified count ("5") would
            // turn the sum into a string via `+=`.
            totals.entities += asCount(result.data?.entities);
            totals.errors += asCount(result.data?.errors);
            totals.skipped += asCount(result.data?.skipped);
            if (kind === 'project') totals.projects++;
            else totals.customers++;
          } catch (err) {
            this.logger.error(`Full sync failed for ${kind} ${idStr}: ${errorMessage(err)}`);
            totals.errors++;
          }
        }
      }

      await this.settingsService.set(REPL_LAST_FULL_SYNC, new Date().toISOString());
      this.eventEmitter.emit(REPLICATION_STATUS_CHANGED);
      this.logger.log(
        `Full sync completed: ${totals.projects} projects, ${totals.customers} customers, ` +
        `${totals.entities} entities, ${totals.skipped} skipped, ${totals.errors} errors`,
      );
    } catch (err) {
      this.logger.error(`Full sync failed: ${errorMessage(err)}`);
    } finally {
      this.syncing = false;
    }
    return totals;
  }

  /**
   * One container's export: the container under its export key, then every
   * replicated collection's members. Projects match by `projectId` (ObjectId
   * or, in old data, string). Customers match by `customerId` — project-bound
   * documents that also name the customer go with their project, and the
   * scope check below drops them here.
   */
  private async buildExport(
    db: mongo.Db,
    kind: ContainerKind,
    container: ReplDoc,
    idStr: string,
    snapshot: ScopeSnapshot,
    sourceInstanceId: string | null,
  ): Promise<Record<string, unknown>> {
    const { ObjectId } = await import('mongodb');
    const oid = new ObjectId(idStr);
    const rootColl = rootCollection(kind);
    const rootKey = Object.entries(EXPORT_COLLECTION).find(([, c]) => c === rootColl)?.[0] ?? rootColl;
    const exportData: Record<string, unknown> = {
      [rootKey]: container,
      // For the receiver's LWW tie-break (H-34). Not an EXPORT_COLLECTION key.
      _sourceInstanceId: sourceInstanceId,
    };
    const memberField = kind === 'project' ? 'projectId' : 'customerId';

    for (const [key, collName] of Object.entries(EXPORT_COLLECTION)) {
      if (collName === 'projects' || collName === 'customers') continue;
      try {
        const docs = await db.collection<ReplDoc>(collName)
          .find({ [memberField]: { $in: [oid, idStr] } })
          .toArray();
        const allowed = docs.filter((doc) => {
          const docId = idToString(doc._id);
          return !!docId && isRefsAllowed(extractRefs(collName, docId, doc), snapshot, 'outbound');
        });

        // Attachments: include the binary if MinIO is available.
        if (key === 'attachments' && this.minioService.isEnabled()) {
          for (const doc of allowed) {
            try {
              const storageKey = typeof doc.storageKey === 'string' ? doc.storageKey : '';
              // `Number(...)` keeps the old coercion of `doc.size < 10MB`:
              // missing → NaN → false, "1000" → 1000 → true.
              const size = Number(doc.size);
              if (storageKey && size < 10 * 1024 * 1024) {
                const stream = await this.minioService.getObject(storageKey);
                const chunks: Buffer[] = [];
                for await (const chunk of stream) {
                  chunks.push(chunkToBuffer(chunk));
                }
                doc._binaryBase64 = Buffer.concat(chunks).toString('base64');
              }
            } catch {
              // Skip binary if fetch fails
            }
          }
        }
        exportData[key] = allowed;
      } catch {
        // Collection may not exist yet
        exportData[key] = [];
      }
    }
    return exportData;
  }

  isSyncing(): boolean {
    return this.syncing;
  }
}
