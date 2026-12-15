import type { ChatAttachmentRef } from './schemas/chat-session.schema';
import type { CodeRef } from './code-refs';
import type { ChatMessagePlace } from './chat-place';

/** The stored fields that make a user message "the same question". */
export interface UserMessageShape {
  role: string;
  content: string;
  attachments?: readonly Pick<ChatAttachmentRef, 'attachmentId'>[];
  codeRefs?: readonly CodeRef[];
  place?: Pick<ChatMessagePlace, 'projectId' | 'customerId'>;
}

const attachmentKey = (m: Pick<UserMessageShape, 'attachments'>): string =>
  (m.attachments ?? []).map((a) => a.attachmentId).join('\n');

const codeRefKey = (m: Pick<UserMessageShape, 'codeRefs'>): string =>
  JSON.stringify((m.codeRefs ?? []).map((r) => (r.kind === 'selection'
    ? [r.kind, r.path, r.startLine, r.endLine, r.text]
    : [r.kind, r.path])));

const placeKey = (m: Pick<UserMessageShape, 'place'>): string =>
  `${m.place?.projectId ? String(m.place.projectId) : ''}|${m.place?.customerId ? String(m.place.customerId) : ''}`;

/**
 * Is `incoming` a resend of the turn that produced no answer (T-559)?
 *
 * A failed (or stopped) turn stores the user message but no assistant
 * message, so the stored conversation ends with that user message. Sending
 * the identical question again ("Erneut senden" in the dock) then retries
 * that turn: the question is not stored a second time. Identical means same
 * text, attachments, code references and place — anything else is a new
 * question and is stored as usual.
 */
export function repeatsUnansweredQuestion(
  messages: readonly UserMessageShape[],
  incoming: Omit<UserMessageShape, 'role'>,
): boolean {
  const last = messages[messages.length - 1];
  if (!last || last.role !== 'user') return false;
  return last.content === incoming.content
    && attachmentKey(last) === attachmentKey(incoming)
    && codeRefKey(last) === codeRefKey(incoming)
    && placeKey(last) === placeKey(incoming);
}
