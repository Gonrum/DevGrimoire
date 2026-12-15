import type { Types } from 'mongoose';
import type { ChatMessage } from './schemas/chat-session.schema';

/** The place (project / customer / tab) a user message was asked from. */
export interface ChatMessagePlace {
  projectId?: Types.ObjectId;
  customerId?: Types.ObjectId;
  label?: string;
  page?: string;
}

/**
 * A dock session is the per-user continuous conversation: it belongs to
 * neither a project nor a customer and is not an IDE agent session.
 */
export function isDockSession(s: { projectId?: unknown; customerId?: unknown; ideAgent?: boolean }): boolean {
  return !s.projectId && !s.customerId && s.ideAgent !== true;
}

export interface ChatTurn {
  place?: ChatMessagePlace;
  /** Index of the first message of the turn (inclusive). */
  start: number;
  /** Index of the last message of the turn (inclusive). */
  end: number;
}

/**
 * Split a message list into turns: one user message plus the non-user
 * messages that follow it. Messages before the first user message form a
 * turn without a place.
 */
export function turnsOf(messages: readonly ChatMessage[]): ChatTurn[] {
  const turns: ChatTurn[] = [];
  messages.forEach((m, i) => {
    const last = turns[turns.length - 1];
    if (m.role === 'user') {
      turns.push(m.place ? { place: m.place, start: i, end: i } : { start: i, end: i });
    } else if (last) {
      last.end = i;
    } else {
      turns.push({ start: i, end: i });
    }
  });
  return turns;
}
