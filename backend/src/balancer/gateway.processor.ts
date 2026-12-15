import { Logger } from '@nestjs/common';
import { Processor, WorkerHost } from '@nestjs/bullmq';
import { DelayedError, Job } from 'bullmq';
import { BALANCER_QUEUE, GatewayJobData, LlmPurpose, Slot, ZERO_USAGE } from './balancer.types';
import { EndpointAllocator } from './endpoint-allocator.service';
import { LlmEndpointsService } from './llm-endpoints.service';
import { LlmClient } from './llm-client.service';
import { LlmHealthService } from './llm-health.service';
import { LlmUsageService } from './llm-usage.service';
import { StreamRelay } from './stream-relay.service';
import { ChatRunner, hasCommittedOutput, progressIntervalMs, readChatJobPayload } from './chat-runner.service';
import { errorMessage } from '../common/narrow';
import { isTransientLlmError } from './llm-errors';

/**
 * Wie lange ein Job auf einen freien, gesunden Endpunkt wartet (H-19).
 * Etwas länger als das Client-Idle-Timeout (POOL_WAIT_TIMEOUT_MS), damit der
 * Client zuerst aufgibt und der Job dann am cancel-Flag endet.
 */
const MAX_QUEUE_WAIT_MS = (() => {
  const n = Number(process.env.POOL_WAIT_TIMEOUT_MS);
  return (Number.isFinite(n) && n > 0 ? n : 120_000) + 30_000;
})();

/**
 * Attempts per endpoint for a chat turn that fails before any output (T-559):
 * a local model that is still loading often answers on the next try. After
 * the last attempt the job fails over to the next endpoint (again with this
 * many attempts). Embedding and workflow keep one attempt per endpoint.
 */
export const CHAT_ATTEMPTS_PER_ENDPOINT = 3;

/**
 * Pause before a chat retry on the same endpoint. LLM_CHAT_RETRY_DELAY_MS,
 * default 3 s; 0 is allowed (checks), anything non-numeric or negative falls
 * back to the default.
 */
export function chatRetryDelayMs(): number {
  const raw = process.env.LLM_CHAT_RETRY_DELAY_MS;
  if (raw === undefined || raw.trim() === '') return 3_000;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 3_000;
}

/** Poll step while pausing or waiting for the endpoint's slot during a retry. */
const RETRY_POLL_MS = 250;

/** While waiting for a busy endpoint, ask the registry at least this often. */
const REGISTRY_RECHECK_MS = 5_000;

const sleep = (ms: number): Promise<void> => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

@Processor(BALANCER_QUEUE, { concurrency: 16 })
export class GatewayProcessor extends WorkerHost {
  constructor(
    private readonly allocator: EndpointAllocator,
    private readonly endpoints: LlmEndpointsService,
    private readonly client: LlmClient,
    private readonly health: LlmHealthService,
    private readonly usage: LlmUsageService,
    private readonly relay: StreamRelay,
    private readonly chatRunner: ChatRunner,
  ) { super(); }

  private readonly logger = new Logger(GatewayProcessor.name);

  /** Persist a usage record without ever letting a monitoring-write failure escape into the request/health path. */
  private async safeRecord(rec: Parameters<LlmUsageService['record']>[0]): Promise<void> {
    try {
      await this.usage.record(rec);
    } catch (err: unknown) {
      this.logger.warn(`usage.record failed (non-fatal): ${errorMessage(err)}`);
    }
  }

  /**
   * Liveness during a retry pause or slot wait: no runner is active, so the
   * processor itself keeps the gateway's idle timer (POOL_WAIT_TIMEOUT_MS)
   * from firing. Returns a tick function; each tick sends at most one
   * `progress` per interval.
   */
  private liveness(jobId: string): () => void {
    let lastAt = Date.now();
    return () => {
      if (Date.now() - lastAt < progressIntervalMs()) return;
      lastAt = Date.now();
      this.relay.publish(jobId, { type: 'progress' });
    };
  }

  /** Waits `ms` while keeping the turn alive; false as soon as the client cancels. */
  private async pauseAlive(jobId: string, ms: number, tick: () => void): Promise<boolean> {
    const until = Date.now() + ms;
    for (;;) {
      if (this.relay.isCancelled(jobId)) return false;
      const left = until - Date.now();
      if (left <= 0) return true;
      await sleep(Math.min(RETRY_POLL_MS, left));
      tick();
    }
  }

  /**
   * Leases the endpoint of the previous attempt again (T-559). The health
   * check is bypassed (see `acquireEndpoint`); a full endpoint is waited for
   * like a full pool, bounded by MAX_QUEUE_WAIT_MS.
   *
   * Waiting is cheap: the registry (Mongo) is asked again only when the
   * endpoint's in-memory slot count dropped or every REGISTRY_RECHECK_MS, not
   * on every poll. A registry error counts as "busy" for this wait — it must
   * not escape `process()`, where BullMQ would restart the job with fresh
   * attempt counters.
   *
   * Result: the slot, or why there is none — `cancelled` (client gone),
   * `gone` (endpoint left the pool), `busy` (still full when the wait ran out).
   */
  private async reacquire(
    jobId: string,
    purpose: LlmPurpose,
    endpointId: string,
    requireVision: boolean | undefined,
    tick: () => void,
  ): Promise<Slot | 'cancelled' | 'gone' | 'busy'> {
    const deadline = Date.now() + MAX_QUEUE_WAIT_MS;
    let askedAt = 0;
    let inFlightWhenAsked = Number.POSITIVE_INFINITY;
    for (;;) {
      if (this.relay.isCancelled(jobId)) return 'cancelled';
      const inFlight = this.allocator.inFlight(endpointId);
      if (inFlight < inFlightWhenAsked || Date.now() - askedAt >= REGISTRY_RECHECK_MS) {
        askedAt = Date.now();
        inFlightWhenAsked = inFlight;
        try {
          const r = await this.allocator.acquireEndpoint(purpose, endpointId, { requireVision });
          if (r === 'gone') return 'gone';
          if (r !== 'busy') return r;
        } catch (err: unknown) {
          this.logger.warn(`retry lease on ${endpointId} failed (treated as busy): ${errorMessage(err)}`);
          // Ask again in about a second, not only at the next regular recheck.
          askedAt = Date.now() - REGISTRY_RECHECK_MS + 1_000;
        }
      }
      if (Date.now() >= deadline) return 'busy';
      if (!(await this.pauseAlive(jobId, RETRY_POLL_MS, tick))) return 'cancelled';
    }
  }

  async process(job: Job<GatewayJobData>): Promise<void> {
    const jobId = String(job.id);
    const { purpose, requireVision } = job.data;
    // BullMQ setzt `job.token` vor dem Aufruf (`Worker.processJob`) und
    // deklariert das Feld inzwischen auch — der `as unknown as { token: string }`
    // hier war die Umgehung einer älteren Typdatei.
    const token = job.token;
    const tried = new Set<string>();
    let lastErrMessage: string | null = null;
    const maxAttempts = purpose === 'chat' ? CHAT_ATTEMPTS_PER_ENDPOINT : 1;
    /** Planned retry on the endpoint that just failed (chat only). */
    let retry: { endpointId: string; attempt: number } | null = null;
    const tick = this.liveness(jobId);
    const publishCancelled = (): void => {
      this.relay.publish(jobId, { type: 'error', status: 499, message: `abgebrochen: ${lastErrMessage ?? 'retry'}` });
    };

    for (;;) {
      let slot: Slot | null;
      let attempt = 1;
      if (retry) {
        const planned: { endpointId: string; attempt: number } = retry;
        retry = null;
        const leased = await this.reacquire(jobId, purpose, planned.endpointId, requireVision, tick);
        if (leased === 'cancelled') { publishCancelled(); return; }
        if (leased === 'gone' || leased === 'busy') {
          // The planned attempt cannot run: it counts as failed and the job
          // moves on to the next endpoint (or ends with this reason). Not a
          // health failure — the endpoint did not answer wrongly.
          lastErrMessage = leased === 'busy'
            ? `Endpunkt nach ${Math.round(MAX_QUEUE_WAIT_MS / 1000)} s weiterhin belegt (Versuch ${planned.attempt}/${maxAttempts} nicht gestartet)`
            : `Endpunkt nicht mehr verfügbar (Versuch ${planned.attempt}/${maxAttempts} nicht gestartet)`;
          tried.add(planned.endpointId);
          continue;
        }
        slot = leased;
        attempt = planned.attempt;
      } else {
        try {
          slot = await this.allocator.acquire(purpose, { requireVision, exclude: tried });
        } catch (err: unknown) {
          // Before the first attempt BullMQ may retry the whole job as before;
          // afterwards a restart would reset the attempt counters (T-559).
          if (lastErrMessage === null) throw err;
          this.relay.publish(jobId, { type: 'error', status: 502, message: `${lastErrMessage} (danach: ${errorMessage(err)})` });
          return;
        }
      }
      if (!slot) {
        if (tried.size === 0) {
          // Nothing free & healthy right now (all busy / unhealthy / none) → wait.
          //
          // Aber nicht ewig (H-19): moveToDelayed zählt nicht als Attempt,
          // `attempts` und `removeOnFail` griffen also nie. Ein Job ohne
          // gesunden Endpunkt lief alle 2 s erneut durch acquire() — für
          // immer, auch nachdem der Client längst aufgegeben hatte. Abbruch,
          // wenn der Client abgebrochen hat oder die Wartezeit abgelaufen ist.
          const waitedMs = Date.now() - (job.timestamp || Date.now());
          if (this.relay.isCancelled(jobId) || waitedMs > MAX_QUEUE_WAIT_MS) {
            this.relay.publish(jobId, {
              type: 'error',
              status: 503,
              message: this.relay.isCancelled(jobId)
                ? 'abgebrochen, bevor ein Endpunkt frei wurde'
                : `kein gesunder ${purpose}-Endpunkt nach ${Math.round(waitedMs / 1000)} s`,
            });
            return;
          }
          await job.moveToDelayed(Date.now() + 2000, token);
          throw new DelayedError();
        }
        break; // Tried every free healthy endpoint this request; all failed.
      }
      if (purpose === 'chat' && attempt === 1 && lastErrMessage !== null) {
        // Failover: the previous endpoint used up its attempts.
        this.relay.publish(jobId, { type: 'retry', attempt: 1, maxAttempts, reason: lastErrMessage, failover: true });
      }
      const startedAt = Date.now();
      try {
        const apiKey = await this.endpoints.getDecryptedApiKey(slot.id);
        if (purpose === 'embedding') {
          // Payload-Feld aus Redis-JSON: `String(unknown)` hätte für ein Objekt
          // "[object Object]" eingebettet statt den Job scheitern zu lassen.
          const raw = job.data.payload.text;
          const text = typeof raw === 'string' ? raw : '';
          const embedding = await this.client.embed({
            provider: slot.provider, baseUrl: slot.baseUrl, model: slot.model, apiKey,
            text, timeoutMs: slot.timeoutMs,
          });
          this.relay.publish(jobId, { type: 'result', data: { embedding }, usage: { ...ZERO_USAGE } });
        } else if (purpose === 'chat') {
          // The runner streams one turn and relays each event (and the terminal
          // `done`) itself; tool execution stays in the chat controller loop.
          await this.chatRunner.run(jobId, slot, apiKey, readChatJobPayload(job.data.payload));
        } else {
          // workflow branch added in Task 13
          throw new Error(`purpose_not_implemented:${purpose}`);
        }
        // A turn the client cancelled ends with `done` too (the runner stops
        // on the cancel flag). It says nothing about the endpoint: neither
        // health credit nor an `ok` in the usage stats (T-544).
        const cancelled = this.relay.isCancelled(jobId);
        if (!cancelled) this.health.recordSuccess(slot.id);
        await this.safeRecord({
          purpose, endpointId: slot.id, model: slot.model,
          ...ZERO_USAGE,
          durationMs: Date.now() - startedAt, status: cancelled ? 'cancelled' : 'ok',
        });
        this.allocator.release(slot.id);
        return;
      } catch (err: unknown) {
        this.allocator.release(slot.id);
        lastErrMessage = errorMessage(err);
        // The client is gone: an error now is most likely the abort itself
        // (or cannot be told apart from it), so the endpoint is not marked
        // down for it (T-544); and a failover would only start a generation
        // nobody reads, on another endpoint's slot.
        if (this.relay.isCancelled(jobId)) {
          await this.safeRecord({
            purpose, endpointId: slot.id, model: slot.model,
            ...ZERO_USAGE,
            durationMs: Date.now() - startedAt, status: 'cancelled', error: lastErrMessage,
          });
          this.relay.publish(jobId, { type: 'error', status: 499, message: `abgebrochen: ${lastErrMessage}` });
          return;
        }
        this.health.recordFailure(slot.id);
        await this.safeRecord({
          purpose, endpointId: slot.id, model: slot.model,
          ...ZERO_USAGE,
          durationMs: Date.now() - startedAt, status: 'error', error: lastErrMessage,
        });
        // Chat that already streamed tokens can't be retried elsewhere (would
        // duplicate output). Embed is atomic → always retriable.
        if (hasCommittedOutput(err)) {
          this.relay.publish(jobId, { type: 'error', status: 502, message: lastErrMessage });
          return;
        }
        // Deterministic failures (HTTP 4xx except 408/429, configuration)
        // would only fail again: fail over at once, as before T-559.
        if (attempt < maxAttempts && isTransientLlmError(err)) {
          // Same endpoint again after a short pause (T-559). Every failed
          // attempt counts for the health circuit above; the retry itself
          // bypasses it (`reacquire`), so the circuit protects other jobs
          // without cutting this job's sequence short.
          this.relay.publish(jobId, {
            type: 'retry', attempt: attempt + 1, maxAttempts, reason: lastErrMessage, failover: false,
          });
          if (!(await this.pauseAlive(jobId, chatRetryDelayMs(), tick))) { publishCancelled(); return; }
          retry = { endpointId: slot.id, attempt: attempt + 1 };
          continue;
        }
        tried.add(slot.id);
        // loop → next free healthy endpoint
      }
    }
    this.relay.publish(jobId, {
      type: 'error', status: 502,
      message: lastErrMessage ?? `all ${purpose} endpoints failed`,
    });
  }
}
