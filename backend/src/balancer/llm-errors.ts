import { isRecord } from '../common/narrow';

/** The upstream answered with an HTTP error status. */
export class LlmHttpError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'LlmHttpError';
  }
}

/** The endpoint is configured so that no request can succeed (e.g. missing API key). */
export class LlmConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LlmConfigError';
  }
}

/** 4xx statuses that may pass on their own: request timeout, rate limit. */
const TRANSIENT_4XX: ReadonlySet<number> = new Set([408, 429]);

/** `fetch` refused the URL itself (undici: TypeError with cause ERR_INVALID_URL). */
function isInvalidUrl(err: unknown): boolean {
  if (!(err instanceof TypeError)) return false;
  const cause: unknown = err.cause;
  return isRecord(cause) && cause.code === 'ERR_INVALID_URL';
}

/**
 * May the same request succeed when simply sent again (T-559)?
 *
 * No for deterministic failures: HTTP 4xx except 408/429 (context length
 * exceeded, auth, unknown model) and configuration errors (missing key, bad
 * URL). Yes for everything else: 5xx, 408/429, timeouts, network errors —
 * and for unknown errors, which are mostly of that kind.
 */
export function isTransientLlmError(err: unknown): boolean {
  if (err instanceof LlmConfigError || isInvalidUrl(err)) return false;
  if (err instanceof LlmHttpError) return err.status >= 500 || TRANSIENT_4XX.has(err.status);
  return true;
}
