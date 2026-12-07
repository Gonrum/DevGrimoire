import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import WebSocket, { WebSocketServer } from 'ws';
import type { IncomingMessage } from 'http';
import type { Duplex } from 'stream';
import { SettingsService } from '../settings/settings.service';
import { PROJECT_CHANGED, ProjectChangeEvent } from '../events/project-event';
import { ReplicationLogWriterService } from './replication-log-writer.service';
import { ReplicationSyncDriverService } from './replication-sync-driver.service';
import { ReplicationPullService } from './replication-pull.service';
import { resolveEngine } from './replication-engine.helpers';
import { asReplicationRole, errorMessage } from './replication-narrow.helpers';
import {
  REPL_ENGINE, REPL_PEER_API_KEY, REPL_PEER_URL, REPL_REALTIME, REPL_ROLE,
} from './replication.constants';
import {
  Coalescer,
  REALTIME_DEBOUNCE_MS,
  REALTIME_HEARTBEAT_MS,
  RealtimeClientState,
  parseRealtimeMessage,
  realtimeBackoffMs,
  realtimeUrl,
} from './replication-realtime.helpers';

export interface RealtimeStatus {
  /** Setting `replication.realtime` (client side, peer role). */
  enabled: boolean;
  state: RealtimeClientState;
  connectedSince: string | null;
  lastWakeAt: string | null;
  lastError: string | null;
  nextRetryAt: string | null;
  /** Peers currently holding the socket to THIS instance (server side). */
  serverClients: number;
}

/** How often the client re-reads its settings (role, URL, key, switch). */
const RECONCILE_MS = 30_000;
/** A connection must stay up this long before the backoff resets. */
const STABLE_MS = 10_000;

/**
 * Wake-up socket between two instances (M-41, T-369).
 *
 * Server: `/api/ws/replication` (wired in main.ts). Sends a debounced
 * `{type:'changed'}` when this instance has something new to hand out — on
 * the log engine after a LOCAL log append, on the legacy engine on a
 * container-bound change event. It carries no data.
 *
 * Client (peer role, `replication.realtime` on): holds an outgoing socket to
 * the peer — outgoing, so it works from behind NAT — and on connect and on
 * every `changed` starts a sync cycle (log) or a pull (legacy) right away.
 * Several wake-ups during a run collapse into one follow-up run.
 */
@Injectable()
export class ReplicationRealtimeService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ReplicationRealtimeService.name);

  // ── server side ──
  private readonly wss = new WebSocketServer({ noServer: true });
  private readonly alive = new WeakMap<WebSocket, boolean>();
  private debounceTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private engineCache: { value: 'legacy' | 'log'; atMs: number } | null = null;

  // ── client side ──
  private socket: WebSocket | null = null;
  private socketTarget: string | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconcileTimer: NodeJS.Timeout | null = null;
  private attempt = 0;
  private stableTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  private readonly status: RealtimeStatus = {
    enabled: false, state: 'disabled', connectedSince: null, lastWakeAt: null,
    lastError: null, nextRetryAt: null, serverClients: 0,
  };
  private readonly wake = new Coalescer(() => this.runSync());

  constructor(
    private settingsService: SettingsService,
    private logWriter: ReplicationLogWriterService,
    private driver: ReplicationSyncDriverService,
    private pullService: ReplicationPullService,
  ) {}

  onModuleInit(): void {
    this.logWriter.setAppendListener((localOrigin) => {
      if (localOrigin) this.scheduleChanged();
    });
    this.heartbeatTimer = setInterval(() => this.heartbeat(), REALTIME_HEARTBEAT_MS);
    this.heartbeatTimer.unref();
    this.reconcileTimer = setInterval(() => void this.reconcile(), RECONCILE_MS);
    this.reconcileTimer.unref();
    void this.reconcile();
  }

  onModuleDestroy(): void {
    this.stopped = true;
    for (const t of [this.debounceTimer, this.heartbeatTimer, this.reconnectTimer, this.stableTimer]) {
      if (t) clearTimeout(t);
    }
    if (this.reconcileTimer) clearInterval(this.reconcileTimer);
    this.closeClient();
    for (const ws of this.wss.clients) ws.terminate();
    this.wss.close();
  }

  getStatus(): RealtimeStatus {
    return { ...this.status, serverClients: this.wss.clients.size };
  }

  // ── server ────────────────────────────────────────────

  /** Take over an authorized upgrade (main.ts has checked the caller). */
  acceptUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.alive.set(ws, true);
      ws.on('pong', () => this.alive.set(ws, true));
      ws.on('error', () => ws.terminate());
      this.send(ws, { type: 'hello' });
      this.logger.log(`Replication wake-up socket opened (${this.wss.clients.size} connected)`);
      ws.on('close', () => {
        this.logger.log(`Replication wake-up socket closed (${this.wss.clients.size} connected)`);
      });
    });
  }

  private send(ws: WebSocket, msg: unknown): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      // A dying socket is cleaned up by the heartbeat.
    }
  }

  private heartbeat(): void {
    for (const ws of this.wss.clients) {
      if (this.alive.get(ws) === false) {
        ws.terminate();
        continue;
      }
      this.alive.set(ws, false);
      try { ws.ping(); } catch { ws.terminate(); }
    }
  }

  /** Debounced broadcast; no-op without listeners. */
  scheduleChanged(): void {
    if (this.wss.clients.size === 0 || this.debounceTimer) return;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      const at = new Date().toISOString();
      for (const ws of this.wss.clients) this.send(ws, { type: 'changed', at });
    }, REALTIME_DEBOUNCE_MS);
    this.debounceTimer.unref();
  }

  private async engine(): Promise<'legacy' | 'log'> {
    const now = Date.now();
    if (this.engineCache && now - this.engineCache.atMs < 10_000) return this.engineCache.value;
    const value = resolveEngine(await this.settingsService.get(REPL_ENGINE));
    this.engineCache = { value, atMs: now };
    return value;
  }

  /** Legacy engine: there is no log, the change event is the signal. Global
   *  events (no project, no customer) never replicate and wake nobody. */
  @OnEvent(PROJECT_CHANGED)
  async onProjectChanged(event: ProjectChangeEvent): Promise<void> {
    if (this.wss.clients.size === 0) return;
    if (event.entity === 'notification') return;
    if (!event.projectId && !event.customerId) return;
    try {
      if ((await this.engine()) === 'legacy') this.scheduleChanged();
    } catch (err) {
      this.logger.debug(`Realtime engine lookup failed: ${errorMessage(err)}`);
    }
  }

  // ── client ────────────────────────────────────────────

  /** Re-read settings and open / close / re-target the client socket. */
  async reconcile(): Promise<void> {
    if (this.stopped) return;
    try {
      const [roleRaw, realtimeRaw, peerUrl, apiKey] = await Promise.all([
        this.settingsService.get(REPL_ROLE),
        this.settingsService.get(REPL_REALTIME),
        this.settingsService.get(REPL_PEER_URL),
        this.settingsService.get(REPL_PEER_API_KEY),
      ]);
      const enabled = realtimeRaw === 'true' && asReplicationRole(roleRaw) === 'peer';
      const target = enabled ? realtimeUrl(peerUrl) : null;
      this.status.enabled = enabled;
      if (!target || !apiKey) {
        if (enabled && !target) this.status.lastError = 'peer URL is not a valid http(s) URL';
        this.closeClient();
        this.status.state = 'disabled';
        this.status.nextRetryAt = null;
        return;
      }
      const wanted = `${target}#${apiKey.length}:${apiKey.slice(-4)}`;
      if (this.socketTarget === wanted && (this.socket || this.reconnectTimer)) return;
      this.closeClient();
      this.socketTarget = wanted;
      this.attempt = 0;
      this.connect(target, apiKey);
    } catch (err) {
      this.logger.warn(`Realtime reconcile failed: ${errorMessage(err)}`);
    }
  }

  private connect(target: string, apiKey: string): void {
    if (this.stopped) return;
    this.reconnectTimer = null;
    this.status.state = 'connecting';
    this.status.nextRetryAt = null;
    const ws = new WebSocket(target, { headers: { Authorization: `Bearer ${apiKey}` }, handshakeTimeout: 15_000 });
    this.socket = ws;

    ws.on('open', () => {
      this.status.state = 'connected';
      this.status.connectedSince = new Date().toISOString();
      this.status.lastError = null;
      this.logger.log(`Replication wake-up socket connected to ${new URL(target).host}`);
      // Reset the backoff only once the connection has proven stable, so an
      // accept-then-drop peer does not get hammered every second.
      this.stableTimer = setTimeout(() => { this.attempt = 0; }, STABLE_MS);
      this.stableTimer.unref();
      // Catch up on whatever happened while disconnected.
      void this.wake.trigger();
    });
    ws.on('message', (data) => {
      const msg = parseRealtimeMessage(data);
      if (msg?.type === 'changed') {
        this.status.lastWakeAt = new Date().toISOString();
        void this.wake.trigger();
      }
    });
    ws.on('unexpected-response', (_req, res) => {
      this.status.lastError = `HTTP ${res.statusCode ?? '?'} on upgrade`;
    });
    ws.on('error', (err) => {
      this.status.lastError = errorMessage(err);
    });
    ws.on('close', () => {
      if (this.socket !== ws) return; // replaced or closed on purpose
      this.socket = null;
      this.status.connectedSince = null;
      if (this.stableTimer) clearTimeout(this.stableTimer);
      this.scheduleReconnect(target, apiKey);
    });
  }

  private scheduleReconnect(target: string, apiKey: string): void {
    if (this.stopped) return;
    const delay = realtimeBackoffMs(this.attempt++);
    this.status.state = 'backoff';
    this.status.nextRetryAt = new Date(Date.now() + delay).toISOString();
    this.reconnectTimer = setTimeout(() => this.connect(target, apiKey), delay);
    this.reconnectTimer.unref();
  }

  private closeClient(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.stableTimer) clearTimeout(this.stableTimer);
    this.reconnectTimer = null;
    this.socketTarget = null;
    const ws = this.socket;
    this.socket = null;
    this.status.connectedSince = null;
    if (ws) {
      ws.removeAllListeners();
      ws.on('error', () => undefined);
      ws.terminate();
    }
  }

  /** One wake-up: log engine → sync cycle, legacy → pull. */
  private async runSync(): Promise<void> {
    try {
      if ((await this.engine()) === 'log') await this.driver.runCycle('realtime');
      else await this.pullService.runPull();
    } catch (err) {
      this.logger.warn(`Realtime-triggered sync failed: ${errorMessage(err)}`);
    }
  }
}
