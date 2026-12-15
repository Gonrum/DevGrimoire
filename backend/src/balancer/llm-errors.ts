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

function isTransientStatus(status: number): boolean {
  return status >= 500 || TRANSIENT_4XX.has(status);
}

/**
 * The provider reported an error inside an otherwise successful (HTTP 200)
 * stream (T-562): Anthropic `event: error`, or an OpenAI-compatible chunk
 * carrying `error`. Without an HTTP status the decision whether a retry may
 * help is taken from the error's type/code (`readStreamError`).
 */
export class LlmStreamError extends Error {
  constructor(message: string, readonly transient: boolean) {
    super(message);
    this.name = 'LlmStreamError';
  }
}

/**
 * Error types/codes that will fail again on the same request: bad request,
 * auth, unknown model, context too long, exhausted quota. Compared lower-case;
 * covers Anthropic (`invalid_request_error` …), OpenAI (`context_length_exceeded`
 * …) and vLLM's exception names (`BadRequestError` …).
 */
const DETERMINISTIC_STREAM_ERRORS: ReadonlySet<string> = new Set([
  'invalid_request_error', 'authentication_error', 'permission_error', 'not_found_error',
  'request_too_large', 'context_length_exceeded', 'invalid_api_key', 'model_not_found',
  'insufficient_quota', 'billing_error', 'badrequesterror', 'authenticationerror',
  'permissiondeniederror', 'notfounderror', 'unprocessableentityerror',
]);

/** Error types/codes known to pass on their own. Unknown ones count as transient too. */
const TRANSIENT_STREAM_ERRORS: ReadonlySet<string> = new Set([
  'overloaded_error', 'api_error', 'rate_limit_error', 'rate_limit_exceeded', 'server_error',
  'timeout', 'timeout_error', 'internalservererror', 'serviceunavailableerror', 'ratelimiterror',
]);

/** HTTP-like status a stream error may carry (`status`, `status_code`, numeric `code`). */
function readErrorStatus(...values: unknown[]): number | undefined {
  for (const v of values) {
    const n = typeof v === 'string' && /^\d{3}$/.test(v) ? Number(v) : v;
    if (typeof n === 'number' && Number.isInteger(n) && n >= 400 && n < 600) return n;
  }
  return undefined;
}

/**
 * Transient unless a type/code or status says otherwise. The most specific
 * field wins: `code`, then `type`, then a numeric status.
 */
function classifyStreamError(code: string | undefined, type: string | undefined, status: number | undefined): boolean {
  for (const key of [code, type]) {
    if (!key) continue;
    const k = key.toLowerCase();
    if (DETERMINISTIC_STREAM_ERRORS.has(k)) return false;
    if (TRANSIENT_STREAM_ERRORS.has(k)) return true;
  }
  if (status !== undefined) return isTransientStatus(status);
  return true;
}

const nonEmptyString = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

/**
 * An error reported inside a stream chunk, or `undefined` for a regular chunk.
 *
 * Recognised shapes (one parsed SSE data line):
 * - Anthropic: `{ type: 'error', error: { type: 'overloaded_error', message } }`
 * - OpenAI-compatible (OpenAI, vLLM, Ollama, LM Studio):
 *   `{ error: { message, type?, code?, status? } }` or `{ error: 'text' }`
 * - legacy vLLM: `{ object: 'error', message, type: 'BadRequestError', code: 400 }`
 *
 * `provider` only labels the message the user ends up seeing.
 */
export function readStreamError(json: unknown, provider: string): LlmStreamError | undefined {
  if (!isRecord(json)) return undefined;
  const raw = json.error;
  const hasError = isRecord(raw) || nonEmptyString(raw) !== undefined;
  if (!hasError && json.type !== 'error' && json.object !== 'error') return undefined;

  // The fields sit in the nested `error` object, or on the frame itself
  // (legacy vLLM, Anthropic without a nested object).
  const src = isRecord(raw) ? raw : json;
  const message = nonEmptyString(raw) ?? nonEmptyString(src.message) ?? nonEmptyString(src.detail);
  // `type: 'error'` on the frame is the frame kind, not the error kind.
  const type = src === json && json.type === 'error' ? undefined : nonEmptyString(src.type);
  const code = nonEmptyString(src.code);
  const status = readErrorStatus(src.status, src.status_code, src.code, json.status, json.status_code);
  const label = [...new Set([type, code].filter((x): x is string => x !== undefined))].join(', ');
  const text = `${provider} stream error${label ? ` (${label})` : ''}: ${(message ?? 'unknown error').slice(0, 500)}`;
  return new LlmStreamError(text, classifyStreamError(code, type, status));
}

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
 * URL), and in-stream errors whose type/code says so (T-562). Yes for
 * everything else: 5xx, 408/429, timeouts, network errors — and for unknown
 * errors, which are mostly of that kind.
 */
export function isTransientLlmError(err: unknown): boolean {
  if (err instanceof LlmConfigError || isInvalidUrl(err)) return false;
  if (err instanceof LlmHttpError) return isTransientStatus(err.status);
  if (err instanceof LlmStreamError) return err.transient;
  return true;
}
