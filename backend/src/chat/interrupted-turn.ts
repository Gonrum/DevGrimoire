/** Longest provider message kept in the stored marker. */
const MAX_REASON_CHARS = 300;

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
  const r = reason.replace(/\s+/g, ' ').trim().slice(0, MAX_REASON_CHARS) || 'Fehler';
  const marker = `[Antwort abgebrochen: ${r}]`;
  return content.trim() ? `${content}\n\n${marker}` : marker;
}
