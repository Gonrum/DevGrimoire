/**
 * Pure parts of the replication wake-up socket (M-41, T-369). The socket only
 * carries "something changed" — the data still moves over the normal push /
 * pull paths, so a lost message costs latency, never consistency.
 */

export const REALTIME_ROUTE = /^\/api\/ws\/replication\/?$/i;
export const REALTIME_BACKOFF_MIN_MS = 1_000;
export const REALTIME_BACKOFF_MAX_MS = 60_000;
export const REALTIME_HEARTBEAT_MS = 25_000;
/** Changes inside this window collapse into one wake-up message. */
export const REALTIME_DEBOUNCE_MS = 500;

export type RealtimeClientState = 'disabled' | 'connecting' | 'connected' | 'backoff';

/** Delay before reconnect attempt `attempt` (0-based): 1 s, 2 s, 4 s … 60 s. */
export function realtimeBackoffMs(attempt: number): number {
  const n = Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 0;
  // 2^6 · 1 s already exceeds the cap; avoid huge exponents.
  return Math.min(REALTIME_BACKOFF_MAX_MS, REALTIME_BACKOFF_MIN_MS * 2 ** Math.min(n, 6));
}

/** http(s)://host/path → ws(s)://host/api/ws/replication. Null for anything else. */
export function realtimeUrl(peerUrl: string | null | undefined): string | null {
  if (!peerUrl) return null;
  let url: URL;
  try {
    url = new URL(peerUrl);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/api/ws/replication`;
  url.search = '';
  url.hash = '';
  return url.toString();
}

/** Who may hold the socket: the same caller the REST replication routes
 *  admit — admin role, unrestricted project AND customer scope, the
 *  replication permission, and no MCP-only key (tool allowlist). */
export function mayUseReplicationSocket(input: {
  role: string;
  projectScopeMode?: string;
  customerScopeMode?: string;
  hasToolAllowlist: boolean;
  mayManageReplication: boolean;
}): boolean {
  if (input.role !== 'admin') return false;
  if ((input.projectScopeMode ?? 'all') !== 'all') return false;
  if ((input.customerScopeMode ?? 'all') !== 'all') return false;
  if (input.hasToolAllowlist) return false;
  return input.mayManageReplication;
}

/** Parse a server message; only `changed` and `hello` exist. */
export function parseRealtimeMessage(raw: unknown): { type: 'changed' | 'hello' } | null {
  let text: string;
  if (typeof raw === 'string') text = raw;
  else if (Buffer.isBuffer(raw)) text = raw.toString('utf8');
  else return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || !('type' in parsed)) return null;
  const type = parsed.type;
  return type === 'changed' || type === 'hello' ? { type } : null;
}

/**
 * Coalescing runner: at most one run at a time; triggers during a run cause
 * exactly one follow-up run. Returns the promise of the run it joined.
 */
export class Coalescer {
  private running: Promise<void> | null = null;
  private pending = false;

  constructor(private readonly task: () => Promise<void>) {}

  trigger(): Promise<void> {
    if (this.running) {
      this.pending = true;
      return this.running;
    }
    this.running = this.loop().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async loop(): Promise<void> {
    do {
      this.pending = false;
      try {
        await this.task();
      } catch {
        // The task logs its own errors; a failure must not stop follow-ups.
      }
    } while (this.pending);
  }
}
