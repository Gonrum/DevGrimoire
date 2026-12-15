import { NotFoundException } from '@nestjs/common';
import type { Types } from 'mongoose';
import { isRecord } from '../common/narrow';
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
