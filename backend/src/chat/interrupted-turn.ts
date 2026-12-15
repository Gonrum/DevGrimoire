/** Longest provider message kept in the stored marker. */
const MAX_REASON_CHARS = 200;

const MARKER_OPEN = '[Antwort abgebrochen: ';

/**
 * The reason as plain text that cannot leave the bracket or render as markup:
 * the provider message reaches markdown views and the model's history.
 * Brackets/angle brackets become parentheses (no `[x](url)` links, no `<url>`
 * autolinks, no early `]`), backticks become quotes, emphasis/strike marks
 * and line breaks go.
 */
function sanitizeReason(reason: string): string {
  const plain = reason
    .replace(/[[<]/g, '(')
    .replace(/[\]>]/g, ')')
    .replace(/`/g, "'")
    .replace(/[*~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return plain.length > MAX_REASON_CHARS ? `${plain.slice(0, MAX_REASON_CHARS - 1)}…` : plain;
}

/**
 * Stored content of a turn that failed after it had produced output (T-562).
 *
 * The marker goes into the content itself rather than a separate field: the
 * history replay sends `content` to the model, so the model learns that its
 * previous answer was cut off, and every view (dock, IDE, MCP `chat_get`)
 * shows it after a reload without a schema or UI change. Plain German like the
 * place line (`[Ort: …]`), since the server has no i18n.
 */
export function markInterruptedTurn(content: string, reason: string): string {
  const marker = `${MARKER_OPEN}${sanitizeReason(reason) || 'Fehler'}]`;
  return content.trim() ? `${content}\n\n${marker}` : marker;
}

/** True when the stored content is nothing but the marker (a failed turn without text). */
export function isBareInterruptedMarker(content: string): boolean {
  const t = content.trim();
  return t.startsWith(MARKER_OPEN) && t.endsWith(']') && !t.includes('\n');
}
