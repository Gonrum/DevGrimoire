import { randomUUID } from 'node:crypto';
import { ConflictException } from '@nestjs/common';
import { errorMessage } from '../common/narrow';

/**
 * One running turn per chat session (T-561).
 *
 * The repeated-question check (T-559) compares against the stored
 * conversation, so two sends of the same session arriving together (double
 * click, two tabs, a network retry) both see the old state and both store and
 * answer the question. A short-lived Redis lock per session serialises them:
 * the second send is refused with 409 `turn_in_progress` before it stores
 * anything.
 *
 * Why Redis and not a Mongo field: Redis is mandatory in this stack (BullMQ),
 * `SET NX PX` gives an atomic acquire with a built-in expiry, and the lock
 * never touches the session document (no write races with `appendMessage`,
 * nothing to clean up after a crash). The lock lives on the balancer queue's
 * own connection, so it holds across all backend instances.
 *
 * - acquire: `SET key token NX PX ttl` — the token identifies the holder
 * - renew:   PEXPIRE only while the key still holds our token
 * - release: DEL only while the key still holds our token (compare-and-delete),
 *   so a holder whose lock expired can never free someone else's lock
 *
 * The TTL is short; a timer renews it while the turn runs. A crashed process
 * stops renewing and the session is free again within one TTL. A turn that
 * hangs in-process stops renewing after `maxHoldMs`.
 */

/** Machine-readable `error` of the 409 body. */
export const TURN_IN_PROGRESS = 'turn_in_progress';

/** The two client methods the lock needs; BullMQ's `RedisClient` has both. */
export interface TurnLockRedis {
  defineCommand(name: string, definition: { numberOfKeys: number; lua: string }): void;
  runCommand(name: string, args: Array<string | number>): Promise<unknown>;
}

/** Lua command names; prefixed so they never collide with BullMQ's own. */
export const TURN_LOCK_COMMANDS = {
  acquire: 'dgChatTurnAcquire',
  renew: 'dgChatTurnRenew',
  release: 'dgChatTurnRelease',
} as const;

const TURN_LOCK_OPS = ['acquire', 'renew', 'release'] as const;

const LUA = {
  acquire: `return redis.call('SET', KEYS[1], ARGV[1], 'NX', 'PX', ARGV[2])`,
  renew: `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('PEXPIRE', KEYS[1], ARGV[2]) end return 0`,
  release: `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0`,
} as const;

export interface TurnLockOptions {
  /** Expiry of a lock nobody renews (crashed process). */
  ttlMs: number;
  /** Renewal interval; well below `ttlMs`. */
  renewMs: number;
  /** Renewal stops after this long, so a hung turn cannot hold the session forever. */
  maxHoldMs: number;
  /** A Redis call slower than this counts as failed. */
  commandTimeoutMs: number;
}

export const DEFAULT_TURN_LOCK_OPTIONS: TurnLockOptions = {
  ttlMs: 60_000,
  renewMs: 20_000,
  // A turn with T-559 retries can take ~15 min; double that as a hard cap.
  maxHoldMs: 30 * 60_000,
  commandTimeoutMs: 3_000,
};

export interface TurnLockLogger {
  warn(message: string): void;
}

export interface TurnLockHandle {
  /** Frees the session; safe to call more than once, never throws. */
  release(): Promise<void>;
}

export const turnLockKey = (sessionId: string): string => `dg:chat-turn:${sessionId}`;

/** The 409 a second send gets while a turn of the session runs. */
export function turnInProgressError(): ConflictException {
  return new ConflictException({
    error: TURN_IN_PROGRESS,
    message: 'Another message of this conversation is still being answered',
  });
}

export class ChatTurnLocks {
  private readonly opts: TurnLockOptions;
  private defined = false;

  constructor(
    private readonly redis: () => Promise<TurnLockRedis>,
    private readonly logger: TurnLockLogger,
    opts: Partial<TurnLockOptions> = {},
  ) {
    this.opts = { ...DEFAULT_TURN_LOCK_OPTIONS, ...opts };
  }

  /**
   * Takes the lock of `sessionId`; `null` when another turn holds it.
   *
   * Fails open: if Redis cannot be reached the turn runs unlocked (logged).
   * The lock guards against duplicates, it is not an access check — and a
   * Redis outage already stops server-mode turns in the balancer queue.
   */
  async acquire(sessionId: string): Promise<TurnLockHandle | null> {
    const key = turnLockKey(sessionId);
    const token = randomUUID();
    let reply: unknown;
    try {
      reply = await this.run('acquire', [key, token, this.opts.ttlMs]);
    } catch (err: unknown) {
      this.logger.warn(`Chat turn lock unavailable for session ${sessionId}, running unlocked: ${errorMessage(err)}`);
      // A timed-out SET may still land later and would leave an ownerless lock
      // (409 for up to the TTL): queue a release with the same token.
      this.run('release', [key, token]).catch(() => { /* expires after its TTL */ });
      return { release: () => Promise.resolve() };
    }
    if (reply !== 'OK') return null;
    return this.holder(sessionId, key, token);
  }

  private holder(sessionId: string, key: string, token: string): TurnLockHandle {
    const startedMs = Date.now();
    let released = false;
    let renewing = false;
    const timer = setInterval(() => {
      if (released || renewing) return;
      if (Date.now() - startedMs >= this.opts.maxHoldMs) {
        clearInterval(timer);
        this.logger.warn(`Chat turn lock of session ${sessionId} held past ${this.opts.maxHoldMs} ms; no longer renewed`);
        return;
      }
      renewing = true;
      this.run('renew', [key, token, this.opts.ttlMs])
        .then((renewed) => {
          if (renewed === 1 || released) return;
          // Expired and possibly taken by another turn: renewing would steal it.
          clearInterval(timer);
          this.logger.warn(`Chat turn lock of session ${sessionId} was lost before the turn ended`);
        })
        .catch((err: unknown) => {
          this.logger.warn(`Renewing the chat turn lock of session ${sessionId} failed: ${errorMessage(err)}`);
        })
        .finally(() => { renewing = false; });
    }, this.opts.renewMs);
    // Never keeps the process alive on shutdown.
    timer.unref?.();

    return {
      release: async () => {
        if (released) return;
        released = true;
        clearInterval(timer);
        try {
          await this.run('release', [key, token]);
        } catch (err: unknown) {
          // The lock then expires after its TTL.
          this.logger.warn(`Releasing the chat turn lock of session ${sessionId} failed: ${errorMessage(err)}`);
        }
      },
    };
  }

  private async run(op: keyof typeof TURN_LOCK_COMMANDS, args: Array<string | number>): Promise<unknown> {
    const call = async (): Promise<unknown> => {
      const client = await this.redis();
      if (!this.defined) {
        // Idempotent; repeated after a failure so a later call can succeed.
        for (const name of TURN_LOCK_OPS) {
          client.defineCommand(TURN_LOCK_COMMANDS[name], { numberOfKeys: 1, lua: LUA[name] });
        }
        this.defined = true;
      }
      return client.runCommand(TURN_LOCK_COMMANDS[op], args);
    };
    let timeout: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        call(),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error(`Redis did not answer within ${this.opts.commandTimeoutMs} ms`)), this.opts.commandTimeoutMs);
          timeout.unref?.();
        }),
      ]);
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }
}
