import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Types } from 'mongoose';
import { isRecord } from '../common/narrow';
import { toolAccessClass } from '../common/permission-gate';
import { RequestContext } from '../common/request-context';
import { actorCanSeeOwner, assertOwnerParamsInScope } from '../common/scope-guard';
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

/** The place as sent by the client, syntactically checked, not yet authorized. */
export interface ChatPlaceInput {
  projectId?: string;
  customerId?: string;
  page?: string;
}

/** A place that passed scope and existence checks; `label` is the owner's name. */
export interface ResolvedPlace {
  projectId?: string;
  customerId?: string;
  label?: string;
  page?: string;
}

const OBJECT_ID_RE = /^[0-9a-f]{24}$/i;
const PAGE_RE = /^[a-z0-9_-]{1,40}$/;

/** Reads one optional id field; `null` marks an invalid value. */
function readId(raw: Record<string, unknown>, key: 'projectId' | 'customerId'): string | undefined | null {
  const value = raw[key];
  if (value === undefined || value === null || value === '') return undefined;
  return typeof value === 'string' && OBJECT_ID_RE.test(value) ? value : null;
}

/**
 * Syntactic check of a client-sent place. At most one of projectId /
 * customerId, ids must be 24-hex. An invalid `page` is a hint only and is
 * dropped silently. A missing place (`undefined`/`null`) means "no place".
 */
export function parsePlaceInput(raw: unknown): ChatPlaceInput | { error: string } {
  if (raw === undefined || raw === null) return {};
  if (!isRecord(raw)) return { error: 'place must be an object' };
  const projectId = readId(raw, 'projectId');
  const customerId = readId(raw, 'customerId');
  if (projectId === null) return { error: 'place.projectId must be a 24-hex id' };
  if (customerId === null) return { error: 'place.customerId must be a 24-hex id' };
  if (projectId && customerId) return { error: 'place may name a project or a customer, not both' };
  const out: ChatPlaceInput = {};
  if (projectId) out.projectId = projectId;
  if (customerId) out.customerId = customerId;
  if (typeof raw.page === 'string' && PAGE_RE.test(raw.page)) out.page = raw.page;
  return out;
}

export interface PlaceLookup {
  projectName(id: string): Promise<string | null>;
  customerName(id: string): Promise<string | null>;
}

/**
 * Authorizes a parsed place for the current actor (403 outside the scope,
 * checked before existence so foreign ids do not leak) and resolves its name
 * (404 for an unknown project/customer).
 */
export async function resolvePlace(input: ChatPlaceInput, lookup: PlaceLookup): Promise<ResolvedPlace> {
  assertOwnerParamsInScope({ projectId: input.projectId, customerId: input.customerId });
  const page = input.page ? { page: input.page } : {};
  if (input.projectId) {
    const label = await lookup.projectName(input.projectId);
    if (label === null) throw new NotFoundException(`Project ${input.projectId} not found`);
    return { projectId: input.projectId, label, ...page };
  }
  if (input.customerId) {
    const label = await lookup.customerName(input.customerId);
    if (label === null) throw new NotFoundException(`Customer ${input.customerId} not found`);
    return { customerId: input.customerId, label, ...page };
  }
  return {};
}

/** Names come from user-editable records: keep them on one line. */
function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * The hint line put in front of a user message so the model knows where it
 * was asked, e.g. `[Ort: Projekt „DevGrimoire“ · Tab todos]` or `[Ort: keiner]`.
 */
export function placeLine(place: ResolvedPlace | ChatMessagePlace | undefined): string {
  if (!place || (!place.projectId && !place.customerId)) return '[Ort: keiner]';
  const kind = place.projectId ? 'Projekt' : 'Kunde';
  const id = (place.projectId ?? place.customerId ?? '').toString();
  // Quote and bracket characters are stripped so a name cannot close the
  // quoted label and forge a second marker.
  const name = oneLine((place.label ?? '').replace(/[„“"[\]]/g, '')) || id;
  // Stored pages are re-validated: only the hint format is ever rendered.
  const tab = place.page && PAGE_RE.test(place.page) ? ` · Tab ${place.page}` : '';
  return `[Ort: ${kind} „${name}“${tab}]`;
}

/**
 * Whether the current actor may see a turn asked at this place. No place and
 * no actor (trusted internal caller) are visible.
 */
export function placeVisible(place: ChatMessagePlace | undefined): boolean {
  if (!place) return true;
  const actor = RequestContext.getUser();
  if (!actor) return true;
  return actorCanSeeOwner(actor, { projectId: place.projectId, customerId: place.customerId });
}

/** Refusal for any non-read tool call in a dock session (model or browser path). */
export const DOCK_WRITE_ERROR = 'Write tools are not available in the chat dock';

/** Whether a tool may run in a dock session: read tools only. */
export function dockAllowsTool(name: string): boolean {
  return toolAccessClass(name) === 'read';
}

/**
 * The dock's tool allowlist: the read tools of the given list. Applied after
 * role intersection and briefing extension, so neither can add a write tool.
 */
export function dockReadOnlyAllowlist(allowlist: string[]): string[] {
  return allowlist.filter(dockAllowsTool);
}

/** The context place of one turn (message, prepare, tool call, upload). */
export interface TurnPlace {
  /** Whether the session is a dock session (read-only, place per message). */
  dock: boolean;
  /** Owner the turn's RAG, attachments and tools are bound to. */
  projectId?: string;
  customerId?: string;
  /**
   * The checked place: always set in dock sessions, in legacy sessions only
   * when the client sent a project/customer place. Never set for IDE agent
   * sessions (they stay bound to their session's project).
   */
  place?: ResolvedPlace;
}

interface PlaceSession {
  projectId?: { toString(): string } | null;
  customerId?: { toString(): string } | null;
  ideAgent?: boolean;
}

/**
 * Determines the context place of a turn and checks it (400 malformed,
 * 403 outside the actor's scope, 404 unknown) before anything is stored.
 *
 * - IDE agent session: the sent place is ignored, owner = session.
 * - Dock session: the sent place (missing = no place).
 * - Legacy project/customer session: the sent place if it names a project or
 *   customer, otherwise the session's owner (old clients, and a legacy session
 *   continued from a page without a place never loses its project pin).
 */
export async function turnPlaceOf(session: PlaceSession, rawPlace: unknown, lookup: PlaceLookup): Promise<TurnPlace> {
  const sessionOwner = {
    ...(session.projectId ? { projectId: session.projectId.toString() } : {}),
    ...(session.customerId ? { customerId: session.customerId.toString() } : {}),
  };
  if (session.ideAgent === true) return { dock: false, ...sessionOwner };
  const parsed = parsePlaceInput(rawPlace);
  if ('error' in parsed) throw new BadRequestException(parsed.error);
  const dock = isDockSession(session);
  if (!dock && !parsed.projectId && !parsed.customerId) return { dock, ...sessionOwner };
  const place = await resolvePlace(parsed, lookup);
  return {
    dock,
    ...(place.projectId ? { projectId: place.projectId } : {}),
    ...(place.customerId ? { customerId: place.customerId } : {}),
    place,
  };
}

/** The checked place in its stored form (ObjectIds); none without an owner. */
export function toMessagePlace(place: ResolvedPlace | undefined): ChatMessagePlace | undefined {
  if (!place || (!place.projectId && !place.customerId)) return undefined;
  return {
    ...(place.projectId ? { projectId: new Types.ObjectId(place.projectId) } : {}),
    ...(place.customerId ? { customerId: new Types.ObjectId(place.customerId) } : {}),
    ...(place.label !== undefined ? { label: place.label } : {}),
    ...(place.page ? { page: place.page } : {}),
  };
}

/** Shown instead of a turn whose place the current actor may not see. */
export const HIDDEN_TURN_TEXT = '[Inhalt aus einem Bereich ohne Zugriff]';

/**
 * The messages as the current actor may see them: each turn asked at a place
 * outside the actor's scope becomes one user placeholder message (no place,
 * no assistant part). Returns the input array itself when nothing is hidden.
 */
export function redactHiddenTurns<M extends ChatMessage>(messages: M[]): Array<M | Pick<ChatMessage, 'role' | 'content' | 'timestamp'>> {
  const turns = turnsOf(messages);
  if (turns.every((t) => placeVisible(t.place))) return messages;
  const out: Array<M | Pick<ChatMessage, 'role' | 'content' | 'timestamp'>> = [];
  for (const turn of turns) {
    if (placeVisible(turn.place)) {
      out.push(...messages.slice(turn.start, turn.end + 1));
    } else {
      out.push({ role: 'user', content: HIDDEN_TURN_TEXT, timestamp: messages[turn.start].timestamp });
    }
  }
  return out;
}

/** Title shown for a dock session whose first question the actor may not see. */
export const DOCK_HIDDEN_TITLE = 'Gespräch';

/**
 * The title of a session as the current actor may see it. A dock session is
 * auto-titled from its first question: when that question's place is hidden,
 * so is the title.
 */
export function visibleSessionTitle(session: {
  title: string;
  projectId?: unknown;
  customerId?: unknown;
  ideAgent?: boolean;
  messages?: readonly Pick<ChatMessage, 'role' | 'place'>[];
}): string {
  if (!isDockSession(session)) return session.title;
  const first = session.messages?.find((m) => m.role === 'user');
  return first && !placeVisible(first.place) ? DOCK_HIDDEN_TITLE : session.title;
}
