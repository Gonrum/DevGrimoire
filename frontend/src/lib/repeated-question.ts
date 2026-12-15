/**
 * Mirror of `repeatsUnansweredQuestion` in the backend (T-559): resending the
 * question of a turn that got no answer retries that turn, so the server does
 * not store it again — and the chat views must not show it twice either.
 * Import-free (structural types) so the node checks can compile it alone.
 */
export interface QuestionLike {
  role: string;
  content: string;
  attachments?: { attachmentId: string }[];
  codeRefs?: ({ kind: 'selection'; path: string; startLine: number; endLine: number; text: string } | { kind: 'file'; path: string })[];
  place?: { projectId?: string; customerId?: string };
}

const attachmentKey = (m: QuestionLike): string => (m.attachments ?? []).map((a) => a.attachmentId).join('\n');

const codeRefKey = (m: QuestionLike): string =>
  JSON.stringify((m.codeRefs ?? []).map((r) => (r.kind === 'selection'
    ? [r.kind, r.path, r.startLine, r.endLine, r.text]
    : [r.kind, r.path])));

const placeKey = (m: QuestionLike): string => `${m.place?.projectId ?? ''}|${m.place?.customerId ?? ''}`;

/** True when `next` repeats the last stored message, an unanswered question. */
export function repeatsUnansweredQuestion(messages: readonly QuestionLike[], next: QuestionLike): boolean {
  const last = messages[messages.length - 1];
  if (!last || last.role !== 'user' || next.role !== 'user') return false;
  return last.content === next.content
    && attachmentKey(last) === attachmentKey(next)
    && codeRefKey(last) === codeRefKey(next)
    && placeKey(last) === placeKey(next);
}
