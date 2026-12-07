import {
  UseGuards,
  Controller, Get, Post, Put, Patch, Param, Body, Query, HttpCode,
  BadRequestException, ConflictException, NotFoundException, Logger,
} from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection } from 'mongoose';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { HttpService } from '@nestjs/axios';
import { firstValueFrom } from 'rxjs';
import { REPLICATION_STATUS_CHANGED } from '../events/project-event';
import { SettingsService } from '../settings/settings.service';
import { ProjectsService } from '../projects/projects.service';
import { ReplicationReceiveService } from './replication-receive.service';
import { ReplicationPushService } from './replication-push.service';
import { ReplicationFullSyncService } from './replication-full-sync.service';
import { ReplicationPullService } from './replication-pull.service';
import { ReplicationScheduler } from './replication.scheduler';
import { ReplicationSyncService } from './replication-sync.service';
import { ReplicationSyncApplyService } from './replication-sync-apply.service';
import { ReplicationSyncDriverService } from './replication-sync-driver.service';
import { ReplicationDeadletterService } from './replication-deadletter.service';
import { ReplicationGcService, GcResult } from './replication-gc.service';
import { ENTITY_COLLECTION, LINK_COLLECTION, rootCollection } from './replication-collections';
import { ReplicationScopeService } from './replication-scope.service';
import { ReplicationBackfillService } from './replication-backfill.service';
import { ReplicationMergeService } from './replication-merge.service';
import { ReplicationRealtimeService, RealtimeStatus } from './replication-realtime.service';
import { CustomersService } from '../customers/customers.service';
import {
  ReplicationDirection, allowsFlow, asDirection, directionFilter, parseDirectionBody, resolveDirection,
} from './replication-direction.helpers';
import { extractRefs, isRefsAllowed } from './replication-scope.helpers';
import { ContainerKind } from './replication-merge.helpers';
import {
  SyncReceiveRequest, SyncReceiveResponse, SyncPullResponse, SyncCycleResult, SyncStatus,
} from './replication-sync.types';
import { Roles } from '../auth/decorators/roles.decorator';
import { UnrestrictedScopeGuard } from '../auth/guards/unrestricted-scope.guard';
import { UserRole } from '../auth/schemas/user.schema';
import {
  REPL_ROLE, REPL_SLAVE_URL, REPL_SLAVE_API_KEY,
  REPL_MASTER_URL, REPL_PEER_URL, REPL_PEER_API_KEY,
  REPL_LAST_SYNC, REPL_LAST_FULL_SYNC, REPL_LAST_PULL, REPL_LAST_SYNC_CYCLE,
  REPL_FULL_SYNC_CRON, REPL_PULL_CRON, REPL_INSTANCE_ID, REPL_ENGINE, REPL_REALTIME,
  ReplicationPayload, ReplicationConfig, ReplicationStatus, ReplicationPullResponse,
} from './replication.constants';
import { resolveEngine, legacyEngineEnabled } from './replication-engine.helpers';
import {
  ReplDoc, asDate, asReplicationRole, errorMessage, isRecord,
} from './replication-narrow.helpers';
import { asObjectArray, asString, idToString, isUnknownArray } from '../common/tool-args';
import { randomUUID } from 'crypto';
import { AdminPermission } from '../auth/decorators/permission-gate.decorator';
import { Permission } from '../common/permissions';


/** Hard cap on entities per pull response — keeps payloads bounded. The client
 *  re-pulls until it sees count < limit, so a backlog catches up over multiple
 *  rounds rather than blowing memory in one shot. */
const PULL_MAX_DOCS = 500;

/**
 * Admin-only as a whole. The receive/pull/sync routes used to have no role
 * requirement: a peer authenticates with an ordinary `cv_` key, so ANY valid
 * user JWT or API key counted as a peer. `full-sync` upserts raw documents
 * straight into the collections (projects, secrets, global harness, MinIO
 * objects), bypassing every service-level scope check, and `pull`/`sync/pull`
 * served raw documents of all replicated projects. The peer's API key must
 * therefore belong to an admin on this instance — with unrestricted scope,
 * because replication is instance-wide and a project-narrowed admin key must
 * not be able to pull every replicated project.
 */
@Roles(UserRole.ADMIN)
@UseGuards(UnrestrictedScopeGuard)
@AdminPermission(Permission.ADMIN_REPLICATION_MANAGE)
@Controller('replication')
export class ReplicationController {
  constructor(
    private receiveService: ReplicationReceiveService,
    private pushService: ReplicationPushService,
    private fullSyncService: ReplicationFullSyncService,
    private pullService: ReplicationPullService,
    private scheduler: ReplicationScheduler,
    private settingsService: SettingsService,
    private projectsService: ProjectsService,
    private httpService: HttpService,
    @InjectConnection() private connection: Connection,
    private eventEmitter: EventEmitter2,
    private syncService: ReplicationSyncService,
    private syncDriver: ReplicationSyncDriverService,
    private deadletterService: ReplicationDeadletterService,
    private gcService: ReplicationGcService,
    private scopeService: ReplicationScopeService,
    private backfillService: ReplicationBackfillService,
    private mergeService: ReplicationMergeService,
    private customersService: CustomersService,
    private realtimeService: ReplicationRealtimeService,
    private syncApplyService: ReplicationSyncApplyService,
  ) {}

  private readonly logger = new Logger(ReplicationController.name);

  // ── Per-container replication direction (M-41) ─────────────

  @Get('projects')
  async listProjectsForReplication() {
    const projects = await this.projectsService.findAll(true);
    return projects.map((p) => {
      const direction = resolveDirection(p.replicationConfig);
      return {
        _id: p._id.toString(),
        name: p.name,
        active: p.active,
        favorite: p.favorite,
        direction,
        // Kept for older peers and UIs (true = any direction).
        replicationEnabled: direction !== 'off',
      };
    });
  }

  /**
   * Set a project's direction. Accepts `{ direction }` or the legacy
   * `{ enabled }` an older peer sends. When the change newly allows outbound,
   * the project's current state is re-sent (log: backfill, legacy: full sync);
   * when it newly allows inbound, the peer is asked to do the same.
   */
  @Patch('projects/:id')
  @Roles(UserRole.ADMIN)
  async setProjectReplication(@Param('id') id: string, @Body() body: unknown) {
    const direction = parseDirectionBody(body);
    if (!direction) {
      throw new BadRequestException('direction (off|push|pull|both) or enabled (boolean) is required');
    }
    const before = await this.projectsService.getReplicationDirection(id);
    const project = await this.projectsService.setReplicationDirection(id, direction);
    // Background: re-sending may take long and the peer may be down; the
    // direction change itself is done and must not wait for it.
    void this.afterDirectionChange('project', id, before ?? 'off', direction).catch((err: unknown) => {
      this.logger.warn(`Follow-up of project ${id} direction change failed: ${errorMessage(err)}`);
    });
    return {
      _id: project._id.toString(),
      name: project.name,
      direction,
      replicationEnabled: direction !== 'off',
    };
  }

  /** Customers with their direction and the projects they are linked to
   *  (for the grouped view). Archived links are left out. */
  @Get('customers')
  async listCustomersForReplication() {
    const db = this.connection.db;
    if (!db) return [];
    const customers = await db.collection<ReplDoc>(rootCollection('customer'))
      .find({}, { projection: { name: 1, status: 1, replicationConfig: 1 } })
      .sort({ name: 1 })
      .toArray();
    const links = await db.collection<ReplDoc>(LINK_COLLECTION)
      .find({ status: { $ne: 'archived' } }, { projection: { customerId: 1, projectId: 1 } })
      .toArray();
    const byCustomer = new Map<string, string[]>();
    for (const l of links) {
      const c = idToString(l.customerId);
      const p = idToString(l.projectId);
      if (!c || !p) continue;
      byCustomer.set(c, [...(byCustomer.get(c) ?? []), p]);
    }
    return customers.flatMap((c) => {
      const id = idToString(c._id);
      if (!id) return [];
      const direction = resolveDirection(c.replicationConfig);
      return [{
        _id: id,
        name: asString(c.name) ?? '',
        status: asString(c.status) ?? '',
        direction,
        replicationEnabled: direction !== 'off',
        projectIds: byCustomer.get(id) ?? [],
      }];
    });
  }

  @Patch('customers/:id')
  @Roles(UserRole.ADMIN)
  async setCustomerReplication(@Param('id') id: string, @Body() body: unknown) {
    const direction = parseDirectionBody(body);
    if (!direction) {
      throw new BadRequestException('direction (off|push|pull|both) or enabled (boolean) is required');
    }
    const before = await this.scopeService.directionOf('customer', id);
    const customer = await this.customersService.setReplicationDirection(id, direction);
    void this.afterDirectionChange('customer', id, before ?? 'off', direction).catch((err: unknown) => {
      this.logger.warn(`Follow-up of customer ${id} direction change failed: ${errorMessage(err)}`);
    });
    return {
      _id: customer._id.toString(),
      name: customer.name,
      direction,
      replicationEnabled: direction !== 'off',
    };
  }

  /** Re-send / re-request a container's state after its direction opened up.
   *  Best effort: failures are logged, the direction change itself stands. */
  private async afterDirectionChange(
    kind: ContainerKind,
    id: string,
    before: ReplicationDirection,
    after: ReplicationDirection,
  ): Promise<void> {
    if (!allowsFlow(before, 'outbound') && allowsFlow(after, 'outbound')) {
      await this.backfillService.refresh(kind, id).catch((err: unknown) => {
        this.logger.warn(`Refresh of ${kind} ${id} failed: ${errorMessage(err)}`);
      });
    }
    if (!allowsFlow(before, 'inbound') && allowsFlow(after, 'inbound')) {
      const peer = await this.counterparty().catch(() => null);
      if (peer?.apiKey) {
        await firstValueFrom(
          this.httpService.post(
            `${peer.url}/api/replication/sync/backfill`,
            { kind, id },
            { headers: { Authorization: `Bearer ${peer.apiKey}` }, timeout: 15000 },
          ),
        ).catch((err: unknown) => {
          // Older peers have no such endpoint — their nightly full sync covers it.
          this.logger.warn(`Asking the peer to re-send ${kind} ${id} failed: ${errorMessage(err)}`);
        });
      }
    }
  }

  /** Counterparty URL + key for the configured role (peer or slave). */
  private async counterparty(): Promise<{ url: string; apiKey: string | null; role: string | null }> {
    const role = await this.settingsService.get(REPL_ROLE);
    const url = role === 'peer'
      ? await this.settingsService.get(REPL_PEER_URL)
      : await this.settingsService.get(REPL_SLAVE_URL);
    const apiKey = role === 'peer'
      ? await this.settingsService.get(REPL_PEER_API_KEY)
      : await this.settingsService.get(REPL_SLAVE_API_KEY);
    if (!url) {
      throw new BadRequestException(role === 'peer' ? 'No peer URL configured' : 'No slave URL configured');
    }
    return { url: url.replace(/\/+$/, ''), apiKey, role };
  }

  /** GET a list from the counterparty; rejects anything but an array of objects. */
  private async fetchRemoteList(path: string): Promise<Record<string, unknown>[]> {
    const { url, apiKey } = await this.counterparty();
    // The answer comes from ANOTHER instance, possibly another version:
    // `asObjectArray` only checks the shape and keeps every object.
    let payload: unknown;
    try {
      const response = await firstValueFrom(
        this.httpService.get<unknown>(`${url}/api/replication/${path}`, {
          headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
          timeout: 15000,
        }),
      );
      payload = response.data;
    } catch (err) {
      throw new BadRequestException(`Peer unreachable: ${errorMessage(err)}`);
    }
    // No silent empty list: the admin should see a broken answer.
    if (!isUnknownArray(payload)) {
      throw new BadRequestException(`Peer returned an unexpected ${path} list (not an array)`);
    }
    return asObjectArray(payload);
  }

  /** Remote direction as reported by the peer; older peers only send the boolean. */
  private remoteDirection(row: Record<string, unknown>): ReplicationDirection {
    return asDirection(row.direction) ?? (row.replicationEnabled === true ? 'both' : 'off');
  }

  /**
   * T-96: Admin browses projects that exist on the configured peer/slave,
   * merged with local existence and direction.
   */
  @Get('remote-projects')
  @Roles(UserRole.ADMIN)
  async listRemoteProjects() {
    const remote = await this.fetchRemoteList('projects');
    const localProjects = await this.projectsService.findAll(true);
    const localMap = new Map(localProjects.map((p) => [p._id.toString(), resolveDirection(p.replicationConfig)]));
    return remote.map((rp) => {
      const id = idToString(rp._id) ?? '';
      const remoteDirection = this.remoteDirection(rp);
      const localDirection = localMap.get(id) ?? 'off';
      return {
        _id: id,
        name: asString(rp.name) ?? '',
        active: rp.active === true,
        favorite: rp.favorite === true,
        remoteDirection,
        remoteReplicationEnabled: remoteDirection !== 'off',
        existsLocally: localMap.has(id),
        localDirection,
        localReplicationEnabled: localDirection !== 'off',
      };
    });
  }

  /** Customers on the peer, merged with local existence and direction (M-41). */
  @Get('remote-customers')
  @Roles(UserRole.ADMIN)
  async listRemoteCustomers() {
    const remote = await this.fetchRemoteList('customers');
    const local = await this.listCustomersForReplication();
    const localMap = new Map(local.map((c) => [c._id, c.direction]));
    return remote.map((rc) => {
      const id = idToString(rc._id) ?? '';
      const remoteDirection = this.remoteDirection(rc);
      const localDirection = localMap.get(id) ?? 'off';
      return {
        _id: id,
        name: asString(rc.name) ?? '',
        status: asString(rc.status) ?? '',
        remoteDirection,
        existsLocally: localMap.has(id),
        localDirection,
      };
    });
  }

  /**
   * T-96 / M-41: set a container's direction ON THE PEER from here
   * (`remoteDirection`, default both) and, if it exists locally, the local
   * one (`localDirection`, default both). A container that only exists on the
   * peer arrives through the peer's re-send and is bootstrapped here with the
   * mirrored direction.
   */
  @Post('import-project/:id')
  @HttpCode(202)
  @Roles(UserRole.ADMIN)
  async importProjectFromPeer(@Param('id') id: string, @Body() body: unknown) {
    return this.importContainer('project', id, body);
  }

  @Post('import-customer/:id')
  @HttpCode(202)
  @Roles(UserRole.ADMIN)
  async importCustomerFromPeer(@Param('id') id: string, @Body() body: unknown) {
    return this.importContainer('customer', id, body);
  }

  private async importContainer(kind: ContainerKind, id: string, body: unknown) {
    const record = isRecord(body) ? body : {};
    const remoteDir = record.remoteDirection === undefined ? 'both' : asDirection(record.remoteDirection);
    const localDir = record.localDirection === undefined ? 'both' : asDirection(record.localDirection);
    if (!remoteDir || !localDir) {
      throw new BadRequestException('remoteDirection/localDirection must be off|push|pull|both');
    }
    const { url, apiKey } = await this.counterparty();
    if (!apiKey) {
      throw new BadRequestException('Peer API key required to set replication remotely');
    }
    try {
      await firstValueFrom(
        this.httpService.patch(
          `${url}/api/replication/${kind === 'project' ? 'projects' : 'customers'}/${id}`,
          // `enabled` for peers that predate `direction`.
          { direction: remoteDir, enabled: remoteDir !== 'off' },
          { headers: { Authorization: `Bearer ${apiKey}` }, timeout: 15000 },
        ),
      );
    } catch (err) {
      throw new BadRequestException(`Failed to set replication on peer: ${errorMessage(err)}`);
    }

    // Also set the local side if the container exists here. Keeps both sides
    // consistent and lets the peer's re-send through LWW.
    const exists = (await this.scopeService.directionOf(kind, id)) !== null;
    if (exists) {
      if (kind === 'project') await this.projectsService.setReplicationDirection(id, localDir);
      else await this.customersService.setReplicationDirection(id, localDir);
    }

    return {
      triggered: true,
      kind,
      id,
      remoteDirection: remoteDir,
      localDirection: exists ? localDir : null,
      message: exists
        ? 'Replication set on both sides.'
        : 'Replication set on the peer. The container arrives with its next re-send.',
    };
  }

  /** The peer asks us to re-send a container (its inbound side opened up). */
  @Post('sync/backfill')
  @HttpCode(200)
  async requestBackfill(@Body() body: unknown) {
    const record = isRecord(body) ? body : {};
    const kind = record.kind === 'project' || record.kind === 'customer' ? record.kind : null;
    const id = asString(record.id);
    if (!kind || !id) throw new BadRequestException('kind (project|customer) and id are required');
    const direction = await this.scopeService.directionOf(kind, id);
    if (direction === null) throw new NotFoundException(`${kind} ${id} not found`);
    // Never re-send what this side does not send anyway.
    if (!allowsFlow(direction, 'outbound')) return { refreshed: false, reason: 'not sent from here' };
    const res = await this.backfillService.refresh(kind, id);
    return { refreshed: true, ...res };
  }

  /** Recent business-key merges and refused merges (M-41). */
  @Get('merges')
  async listMerges() {
    return this.mergeService.listRecent(50);
  }

  // ── Config CRUD ──────────────────────────────────

  @Get('config')
  async getConfig(): Promise<ReplicationConfig> {
    const [role, slaveUrl, slaveApiKey, masterUrl, peerUrl, peerApiKey, cron, pullCron, instanceId, engineRaw, realtimeRaw] = await Promise.all([
      this.settingsService.getOrDefault(REPL_ROLE, 'standalone'),
      this.settingsService.get(REPL_SLAVE_URL),
      this.settingsService.get(REPL_SLAVE_API_KEY),
      this.settingsService.get(REPL_MASTER_URL),
      this.settingsService.get(REPL_PEER_URL),
      this.settingsService.get(REPL_PEER_API_KEY),
      this.settingsService.getOrDefault(REPL_FULL_SYNC_CRON, '0 3 * * *'),
      this.settingsService.getOrDefault(REPL_PULL_CRON, '0 * * * *'),
      this.getOrCreateInstanceId(),
      this.settingsService.get(REPL_ENGINE),
      this.settingsService.get(REPL_REALTIME),
    ]);

    return {
      // Echte Prüfung statt Behauptung: ein unbekannter gespeicherter Wert wird
      // als 'standalone' gemeldet statt als ungültige Rolle ins Frontend zu
      // laufen (dessen Select ihn nicht darstellen könnte).
      role: asReplicationRole(role) ?? 'standalone',
      slaveUrl: slaveUrl || undefined,
      slaveApiKey: slaveApiKey ? '***' : undefined,
      masterUrl: masterUrl || undefined,
      peerUrl: peerUrl || undefined,
      peerApiKey: peerApiKey ? '***' : undefined,
      fullSyncCron: cron,
      pullCron,
      instanceId,
      engine: resolveEngine(engineRaw),
      realtime: realtimeRaw === 'true',
    };
  }

  /**
   * Admin-only, wie die sechs anderen Schreib-/Aktionsrouten dieser Datei.
   *
   * War ungegated und ist damit die folgenreichste der Lücken: `role: 'slave'`
   * aktiviert den globalen `ReplicationReadonlyGuard` und legt die Instanz für
   * ALLE Nutzer lahm; `peerUrl`/`slaveUrl`/`masterUrl` werden ungeprüft
   * persistiert (kein `new URL()`, keine Schema- oder IP-Prüfung) und sind das
   * Ziel von `test-connection` (SSRF-Leseorakel, gibt den Fehlertext zurück)
   * und `trigger-full-sync` (schickt alle replizierten Projekte inkl.
   * Base64-Anhängen an diese URL). Zusammen mit dem ebenfalls ungegateden
   * `GET /api/settings/:key` war die Kette vollständig: erst den Peer-API-Key
   * lesen, dann die eigene Gegenstelle aufsetzen.
   *
   * `@Body() body: Partial<ReplicationConfig>` ist ein Interface, die globale
   * ValidationPipe überspringt es also — die manuellen Prüfungen unten sind
   * derzeit die einzigen. Ein echtes DTO mit class-validator steht noch aus.
   */
  @Put('config')
  @Roles(UserRole.ADMIN)
  async updateConfig(@Body() body: Partial<ReplicationConfig>): Promise<ReplicationConfig> {
    if (body.role && !['standalone', 'master', 'slave', 'peer'].includes(body.role)) {
      throw new BadRequestException('Invalid role');
    }
    if (body.engine !== undefined && !['legacy', 'log'].includes(body.engine)) {
      throw new BadRequestException('Invalid engine (expected "legacy" or "log")');
    }
    if (body.role !== undefined) await this.settingsService.set(REPL_ROLE, body.role);
    if (body.realtime !== undefined && typeof body.realtime !== 'boolean') {
      throw new BadRequestException('Invalid realtime (expected boolean)');
    }
    if (body.engine !== undefined) await this.settingsService.set(REPL_ENGINE, body.engine);
    if (body.realtime !== undefined) await this.settingsService.set(REPL_REALTIME, body.realtime ? 'true' : 'false');
    if (body.slaveUrl !== undefined) await this.settingsService.set(REPL_SLAVE_URL, body.slaveUrl);
    if (body.slaveApiKey !== undefined && body.slaveApiKey !== '***') {
      await this.settingsService.set(REPL_SLAVE_API_KEY, body.slaveApiKey);
    }
    if (body.masterUrl !== undefined) await this.settingsService.set(REPL_MASTER_URL, body.masterUrl);
    if (body.peerUrl !== undefined) await this.settingsService.set(REPL_PEER_URL, body.peerUrl);
    if (body.peerApiKey !== undefined && body.peerApiKey !== '***') {
      await this.settingsService.set(REPL_PEER_API_KEY, body.peerApiKey);
    }
    if (body.fullSyncCron !== undefined) {
      // Validate FIRST so we don't persist a bad expression that the scheduler
      // would silently fail to apply on next restart. rescheduleFullSync throws
      // BadRequestException on invalid cron, which Nest maps to 400.
      this.scheduler.rescheduleFullSync(body.fullSyncCron);
      await this.settingsService.set(REPL_FULL_SYNC_CRON, body.fullSyncCron);
    }
    if (body.pullCron !== undefined) {
      this.scheduler.reschedulePull(body.pullCron);
      await this.settingsService.set(REPL_PULL_CRON, body.pullCron);
    }

    this.eventEmitter.emit(REPLICATION_STATUS_CHANGED);
    // Apply role / URL / key / switch to the wake-up socket right away.
    await this.realtimeService.reconcile();
    return this.getConfig();
  }

  /** Wake-up socket state plus the status line of the replication page
   *  (M-41, T-369/T-370): last catch-up, LWW skips, recent merges. */
  @Get('realtime')
  async getRealtimeStatus(): Promise<RealtimeStatus & {
    lastPull: string | null;
    lastSyncCycle: string | null;
    lwwSkips: number;
    merges: number;
    conflicts: number;
  }> {
    const [lastPull, lastSyncCycle, merges] = await Promise.all([
      this.settingsService.get(REPL_LAST_PULL),
      this.settingsService.get(REPL_LAST_SYNC_CYCLE),
      this.mergeService.listRecent(50),
    ]);
    return {
      ...this.realtimeService.getStatus(),
      lastPull,
      lastSyncCycle,
      lwwSkips: this.receiveService.getLwwSkipCount() + this.syncApplyService.getLwwSkipCount(),
      merges: merges.filter((m) => m.action !== 'conflict').length,
      conflicts: merges.filter((m) => m.action === 'conflict').length,
    };
  }

  // ── Status ───────────────────────────────────────

  @Get('status')
  async getStatus(): Promise<ReplicationStatus> {
    const [role, instanceId, lastSync, lastFullSync, lastPull] = await Promise.all([
      this.settingsService.getOrDefault(REPL_ROLE, 'standalone'),
      this.getOrCreateInstanceId(),
      this.settingsService.get(REPL_LAST_SYNC),
      this.settingsService.get(REPL_LAST_FULL_SYNC),
      this.settingsService.get(REPL_LAST_PULL),
    ]);

    const stats = await this.pushService.getQueueStats();

    // Test connectivity to the configured counterparty (slave for master, peer-peer)
    let connected = false;
    if (role === 'master' || role === 'peer') {
      const counterpartyUrl = role === 'peer'
        ? await this.settingsService.get(REPL_PEER_URL)
        : await this.settingsService.get(REPL_SLAVE_URL);
      const apiKey = role === 'peer'
        ? await this.settingsService.get(REPL_PEER_API_KEY)
        : await this.settingsService.get(REPL_SLAVE_API_KEY);
      if (counterpartyUrl) {
        try {
          await firstValueFrom(
            this.httpService.get(`${counterpartyUrl}/api/replication/status`, {
              headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
              timeout: 5000,
            }),
          );
          connected = true;
        } catch {
          connected = false;
        }
      }
    }

    return {
      role,
      instanceId,
      connected,
      lastSync,
      lastFullSync,
      lastPull,
      queueSize: stats.pending,
      failedCount: stats.failed,
    };
  }

  // ── Receive Endpoints (Slave) ────────────────────

  @Post('receive')
  @HttpCode(200)
  async receive(@Body() payload: ReplicationPayload) {
    await this.assertLegacyEngine();
    const result = await this.receiveService.applyChange(payload);
    return result;
  }

  @Post('full-sync')
  @HttpCode(200)
  async receiveFullSync(@Body() projectExport: Record<string, unknown>) {
    await this.assertLegacyEngine();
    const result = await this.receiveService.applyFullSync(projectExport);
    return result;
  }

  /** Reject legacy inbound once this instance has cut over to the log engine
   *  (Plan 4). The change-stream log path (/sync/receive, /sync/pull) is the
   *  only inbound under 'log' — a still-legacy peer's push is a misconfig. */
  private async assertLegacyEngine(): Promise<void> {
    if (!legacyEngineEnabled(await this.settingsService.get(REPL_ENGINE))) {
      throw new ConflictException('Legacy engine disabled (REPL_ENGINE=log) — use /sync/receive');
    }
  }

  /**
   * Pull-side endpoint: serves a delta of changes since `since` for the
   * requested projects and customers (M-41: `customerIds`). Used by peers
   * behind NAT/firewall that can push but cannot receive inbound. The server
   * enforces its own OUTBOUND direction: containers that do not send from
   * here are dropped even if requested, and every document passes the scope
   * rule (a customer↔project link only when both ends send).
   */
  @Get('pull')
  async pullChanges(
    @Query('since') since?: string,
    @Query('projectIds') projectIdsCsv?: string,
    @Query('customerIds') customerIdsCsv?: string,
  ): Promise<ReplicationPullResponse> {
    const sinceDate = since ? new Date(since) : new Date(0);
    if (isNaN(sinceDate.getTime())) {
      throw new BadRequestException('Invalid `since` timestamp');
    }
    const parseCsv = (csv?: string) => (csv || '').split(',').map((s) => s.trim()).filter(Boolean);
    const requested = { project: parseCsv(projectIdsCsv), customer: parseCsv(customerIdsCsv) };
    const until = new Date();
    if (requested.project.length === 0 && requested.customer.length === 0) {
      return { changes: [], until: until.toISOString(), count: 0 };
    }

    const db = this.connection.db;
    if (!db) return { changes: [], until: until.toISOString(), count: 0 };

    const { ObjectId } = await import('mongodb');
    const instanceId = await this.getOrCreateInstanceId();
    const snapshot = await this.scopeService.snapshot();
    const changes: ReplicationPayload[] = [];

    for (const kind of ['project', 'customer'] as const) {
      const oids = requested[kind].filter((id) => ObjectId.isValid(id)).map((id) => new ObjectId(id));
      if (oids.length === 0) continue;
      // Explicit TSchema: these documents go 1:1 to the peer.
      const containers = await db.collection<ReplDoc>(rootCollection(kind))
        .find({ _id: { $in: oids }, ...directionFilter('outbound') })
        .toArray();
      const memberField = kind === 'project' ? 'projectId' : 'customerId';

      for (const container of containers) {
        if (changes.length >= PULL_MAX_DOCS) break;
        // `_id` is always set; without the check an `undefined` would run into
        // the filter as `$in: [undefined, "undefined"]` and match documents
        // WITHOUT the field instead of nothing.
        const idStr = idToString(container._id);
        if (!idStr) continue;
        const scopeRef = kind === 'project'
          ? { projectId: idStr, customerId: null }
          : { projectId: null, customerId: idStr };

        const containerUpdatedAt = asDate(container.updatedAt);
        if (containerUpdatedAt && containerUpdatedAt > sinceDate) {
          changes.push({
            event: { ...scopeRef, entity: kind, action: 'updated', entityId: idStr },
            document: container,
            timestamp: until.toISOString(),
            sourceInstanceId: instanceId,
          });
        }

        for (const [entity, collName] of Object.entries(ENTITY_COLLECTION)) {
          if (changes.length >= PULL_MAX_DOCS) break;
          // Roots are handled above and carry no member field.
          if (collName === 'projects' || collName === 'customers') continue;
          try {
            const docs = await db.collection<ReplDoc>(collName)
              .find({
                [memberField]: { $in: [container._id, idStr] },
                updatedAt: { $gt: sinceDate },
              })
              .sort({ updatedAt: 1 })
              .limit(PULL_MAX_DOCS - changes.length)
              .toArray();
            for (const doc of docs) {
              const entityId = idToString(doc._id);
              if (!entityId) continue;
              const refs = extractRefs(collName, entityId, doc);
              if (!isRefsAllowed(refs, snapshot, 'outbound')) continue;
              changes.push({
                event: { projectId: refs.projectId, customerId: refs.customerId, entity, action: 'updated', entityId },
                document: doc,
                timestamp: until.toISOString(),
                sourceInstanceId: instanceId,
              });
            }
          } catch {
            // collection might not exist yet
          }
        }
      }
    }

    return {
      changes,
      until: until.toISOString(),
      count: changes.length,
    };
  }

  /** Inbound push batch (log-based sync engine). Mirrors /receive but for the
   *  new replication_log wire format. Guarded by the global JwtAuthGuard. */
  @Post('sync/receive')
  @HttpCode(200)
  async syncReceive(@Body() body: SyncReceiveRequest): Promise<SyncReceiveResponse> {
    if (!body || !Array.isArray(body.entries)) {
      throw new BadRequestException('entries[] required');
    }
    const result = await this.syncService.receiveBatch(body);
    this.eventEmitter.emit(REPLICATION_STATUS_CHANGED);
    return result;
  }

  /** Serve a page of the local replication_log to a pulling peer. */
  @Get('sync/pull')
  async syncPull(
    @Query('since') since?: string,
    @Query('limit') limit?: string,
  ): Promise<SyncPullResponse> {
    const sinceN = Number(since ?? '0');
    const limitN = Number(limit ?? '500');
    if (!Number.isFinite(sinceN) || sinceN < 0) {
      throw new BadRequestException('Invalid `since`');
    }
    return this.syncService.servePull(sinceN, Number.isFinite(limitN) ? limitN : 500);
  }

  /** Manually trigger one sync cycle (UI button). No-op unless this instance is
   *  the active driver with a configured peer — returns skippedReason then. */
  @Post('sync/now')
  @HttpCode(200)
  async syncNow(): Promise<SyncCycleResult> {
    return this.syncDriver.runCycle('manual');
  }

  /** Cursor/lag snapshot for the sync engine (status dashboard). */
  @Get('sync/status')
  async syncStatus(): Promise<SyncStatus> {
    return this.syncDriver.getSyncStatus();
  }

  /** Manually prune the replication_log by age now (ops / first-run cleanup).
   *  The scheduled pass runs daily; this triggers one immediately. */
  @Post('gc/run')
  @HttpCode(200)
  @Roles(UserRole.ADMIN)
  async runGc(): Promise<GcResult> {
    return this.gcService.runGc();
  }

  /** List final (pending) deadletters for the admin UI. */
  @Get('deadletter')
  async listDeadletters() {
    const rows = await this.deadletterService.listPending();
    return { count: rows.length, items: rows };
  }

  /** Re-apply a deadletter's stored payload via the idempotent apply path.
   *  Destructive (re-writes an entity) → admin-only; the read-only list stays open. */
  @Post('deadletter/:id/replay')
  @HttpCode(200)
  @Roles(UserRole.ADMIN)
  async replayDeadletter(@Param('id') id: string) {
    return this.deadletterService.replay(id);
  }

  /** Permanently discard a deadletter (admin decided it's obsolete). Destructive
   *  → admin-only. */
  @Post('deadletter/:id/discard')
  @HttpCode(200)
  @Roles(UserRole.ADMIN)
  async discardDeadletter(@Param('id') id: string) {
    return this.deadletterService.discard(id);
  }

  /** Trigger an inbound pull from the configured peer (manual UI button). */
  @Post('trigger-pull')
  @Roles(UserRole.ADMIN)
  @HttpCode(200)
  async triggerPull() {
    const result = await this.pullService.runPull();
    return result;
  }

  // ── Master Actions ───────────────────────────────

  @Post('test-connection')
  @Roles(UserRole.ADMIN)
  @HttpCode(200)
  async testConnection() {
    const role = await this.settingsService.get(REPL_ROLE);
    const counterpartyUrl = role === 'peer'
      ? await this.settingsService.get(REPL_PEER_URL)
      : await this.settingsService.get(REPL_SLAVE_URL);
    const apiKey = role === 'peer'
      ? await this.settingsService.get(REPL_PEER_API_KEY)
      : await this.settingsService.get(REPL_SLAVE_API_KEY);
    if (!counterpartyUrl) {
      throw new BadRequestException(
        role === 'peer' ? 'No peer URL configured' : 'No slave URL configured',
      );
    }

    const start = Date.now();
    try {
      await firstValueFrom(
        this.httpService.get(`${counterpartyUrl}/api/replication/status`, {
          headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
          timeout: 10000,
        }),
      );
      return { success: true, latency: Date.now() - start };
    } catch (err) {
      return { success: false, latency: Date.now() - start, error: errorMessage(err) };
    }
  }

  // Absichtlich synchron: der Full-Sync wird fire-and-forget gestartet, es gibt
  // hier nichts zu erwarten. Als `async` ohne `await` war das nur Rauschen.
  @Post('trigger-full-sync')
  @Roles(UserRole.ADMIN)
  @HttpCode(200)
  triggerFullSync(@Query('projectId') projectId?: string) {
    if (this.fullSyncService.isSyncing()) {
      return { started: false, reason: 'Already syncing' };
    }
    // Fire-and-forget. When projectId is present, only that single project
    // is synced — used by the per-project "Sync now" button in the UI and
    // by the auto-sync-on-enable flow.
    this.fullSyncService.runFullSync(projectId || undefined).catch(() => {});
    return { started: true, projectId: projectId || null };
  }

  @Post('queue/clear-failed')
  @Roles(UserRole.ADMIN)
  @HttpCode(200)
  async clearFailed() {
    const cleared = await this.pushService.clearFailed();
    return { cleared };
  }

  // ── Promote (Slave → Master) ─────────────────────

  @Post('promote')
  @Roles(UserRole.ADMIN)
  @HttpCode(200)
  async promote() {
    const role = await this.settingsService.get(REPL_ROLE);
    if (role !== 'slave') {
      throw new BadRequestException('Only a slave can be promoted');
    }
    await this.settingsService.set(REPL_ROLE, 'master');
    this.eventEmitter.emit(REPLICATION_STATUS_CHANGED);
    return { role: 'master', message: 'Instance promoted to master' };
  }

  // ── Helpers ──────────────────────────────────────

  private async getOrCreateInstanceId(): Promise<string> {
    let id = await this.settingsService.get(REPL_INSTANCE_ID);
    if (!id) {
      id = randomUUID();
      await this.settingsService.set(REPL_INSTANCE_ID, id);
    }
    return id;
  }
}
