/**
 * Error reported inside an LLM stream after HTTP 200 (T-562), browser side.
 * Mirror of the shape check in `backend/src/balancer/llm-errors.ts`
 * (`readStreamError`), without the retry classification: the browser client
 * does not retry, it only has to fail instead of ending as an empty answer.
 *
 * Recognised frames: OpenAI-compatible `{ error: { message, … } }` or
 * `{ error: 'text' }`, Anthropic `{ type: 'error', error: { … } }`, legacy vLLM
 * `{ object: 'error', message, … }`. Import-free so the node check can compile it alone.
 */

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const nonEmptyString = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

/** The error message of an error frame, or `undefined` for a regular chunk. */
export function readStreamErrorMessage(json: unknown): string | undefined {
  if (!isRecord(json)) return undefined;
  const raw = json.error;
  const hasError = isRecord(raw) || nonEmptyString(raw) !== undefined;
  if (!hasError && json.type !== 'error' && json.object !== 'error') return undefined;
  const src = isRecord(raw) ? raw : json;
  const message = nonEmptyString(raw) ?? nonEmptyString(src.message) ?? nonEmptyString(src.detail);
  const type = src === json && json.type === 'error' ? undefined : nonEmptyString(src.type);
  const code = nonEmptyString(src.code);
  const label = [...new Set([type, code].filter((x): x is string => x !== undefined))].join(', ');
  return `LLM stream error${label ? ` (${label})` : ''}: ${(message ?? 'unknown error').slice(0, 500)}`;
}
