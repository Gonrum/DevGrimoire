import { BadRequestException, Injectable, Optional, Logger, NotFoundException, OnModuleInit } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import { Model, Types } from 'mongoose';
import {
  ChatSession,
  ChatSessionDocument,
  ChatMessage,
  ChatContextRef,
  ChatResponseMetrics,
  ChatToolCallRecord,
  ChatAttachmentRef,
} from './schemas/chat-session.schema';
import { User, UserDocument, UserRole } from '../auth/schemas/user.schema';
import { PROJECT_CHANGED, ProjectChangeEvent } from '../events/project-event';
import { errorMessage } from '../common/narrow';
import type { CodeRef } from './code-refs';
import { placeVisible, turnsOf, visibleSessionTitle, type ChatMessagePlace } from './chat-place';
import { RequestContext } from '../common/request-context';
import { assertSafeCascadeId } from '../common/cascade-guard';
import { WorkspacesService } from '../workspaces/workspaces.service';
import { actorCanSeeOwner, assertOwnerInScope, assertOwnerParamsInScope } from '../common/scope-guard';

interface AppendMessageInput {
  role: ChatMessage['role'];
  content: string;
  contextUsed?: ChatContextRef[];
  toolCalls?: ChatToolCallRecord[];
  attachments?: ChatAttachmentRef[];
  metrics?: ChatResponseMetrics;
  codeRefs?: CodeRef[];
  place?: ChatMessagePlace;
}

/** Shape produced by `ChatService.defaultTitle()` (de-DE, locale-dependent separators). */
const DEFAULT_TITLE_RE = /^Chat \d{2}\.\d{2}\.\d{4}, \d{2}:\d{2}$/;

@Injectable()
export class ChatService implements OnModuleInit {
  private readonly logger = new Logger(ChatService.name);

  constructor(
    @InjectModel(ChatSession.name)
    private readonly chatModel: Model<ChatSessionDocument>,
    @InjectModel(User.name)
    private readonly userModel: Model<UserDocument>,
    private readonly eventEmitter: EventEmitter2,
    // Optional so checks can build the service without the workspaces module.
    @Optional() private readonly workspaces?: WorkspacesService,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.migrateLegacySessions();
  }

  /**
   * One-time migration: chat sessions created before per-user scoping (M-7)
   * have no userId. Assign them to the first admin so they don't disappear
   * from the UI. If no admin exists, the orphans are left as-is — they will
   * fail any user-scoped query, which is the safe default.
   */
  private async migrateLegacySessions(): Promise<void> {
    try {
      const orphanCount = await this.chatModel.countDocuments({ userId: { $exists: false } }).exec();
      if (orphanCount === 0) return;
      const admin = await this.userModel.findOne({ role: UserRole.ADMIN }).exec();
      if (!admin) {
        this.logger.warn(
          `Found ${orphanCount} legacy chat session(s) without userId, but no admin user exists to claim them.`,
        );
        return;
      }
      const result = await this.chatModel
        .updateMany({ userId: { $exists: false } }, { $set: { userId: admin._id } })
        .exec();
      this.logger.log(
        `Migrated ${result.modifiedCount} legacy chat session(s) to admin user "${admin.username}" (${String(admin._id)}).`,
      );
    } catch (err: unknown) {
      this.logger.warn(`Legacy chat session migration failed: ${errorMessage(err)}`);
    }
  }

  async createSession(
    owner: { projectId?: string; customerId?: string },
    userId: string,
    title?: string,
    binding: { workspaceId?: string; ideAgent?: boolean } = {},
  ): Promise<ChatSessionDocument> {
    // Neither id = a ChatDock session (one continuous conversation per user).
    if (owner.projectId && owner.customerId) {
      throw new BadRequestException('projectId and customerId are mutually exclusive');
    }
    // A chat session pulls RAG context and runs tools for its owner — a
    // narrowed actor must not open one on a project/customer outside its scope.
    assertOwnerParamsInScope(owner);
    const ideAgent = binding.ideAgent === true;
    let workspaceId: Types.ObjectId | undefined;
    if (ideAgent) {
      if (!binding.workspaceId || !owner.projectId) {
        throw new BadRequestException('ideAgent requires workspaceId and projectId');
      }
      if (!this.workspaces) throw new BadRequestException('Workspaces are not available');
      // findById enforces the caller's project access (403) and 404 for unknown ids.
      const ws = await this.workspaces.findById(binding.workspaceId);
      if (ws.projectId.toString() !== owner.projectId) {
        throw new BadRequestException('Workspace does not belong to this project');
      }
      workspaceId = ws._id;
    } else if (binding.workspaceId) {
      throw new BadRequestException('workspaceId requires ideAgent');
    }
    const session = await this.chatModel.create({
      ...(ideAgent ? { workspaceId, ideAgent: true } : {}),
      projectId: owner.projectId,
      customerId: owner.customerId,
      userId,
      title: title?.trim() || this.defaultTitle(),
      messages: [],
    });
    this.emit(owner.projectId || null, session._id.toString(), 'created', userId, `Chat "${session.title}" erstellt`, owner.customerId || null);
    return session;
  }

  async listSessions(
    owner: { projectId?: string; customerId?: string },
    userId: string,
    options: { includeArchived?: boolean; limit?: number; offset?: number; workspaceId?: string } = {},
  ): Promise<ChatSessionDocument[]> {
    if (!owner.projectId && !owner.customerId) {
      throw new BadRequestException('projectId or customerId is required');
    }
    assertOwnerParamsInScope(owner);
    const filter: Record<string, unknown> = { userId };
    if (owner.projectId) filter.projectId = owner.projectId;
    if (owner.customerId) filter.customerId = owner.customerId;
    if (options.workspaceId !== undefined) {
      if (!owner.projectId || !/^[0-9a-f]{24}$/i.test(options.workspaceId)) {
        throw new BadRequestException('workspaceId must be a valid id and requires projectId');
      }
      filter.workspaceId = new Types.ObjectId(options.workspaceId);
      filter.ideAgent = true;
    } else {
      // IDE agent sessions belong to their workspace, not to the ChatDock.
      filter.ideAgent = { $ne: true };
    }
    if (!options.includeArchived) filter.archived = { $ne: true };
    // The agent panel lists by title and loads one session on demand; the
    // stored turns (tool output, file text) stay out of the list.
    const projection = options.workspaceId !== undefined ? { messages: 0 } : undefined;
    let query = this.chatModel.find(filter, projection).sort({ updatedAt: -1 });
    if (options.offset) query = query.skip(options.offset);
    if (options.limit) query = query.limit(options.limit);
    return query.exec();
  }

  /**
   * All of the user's ChatDock sessions (dock and legacy project/customer
   * ones, no IDE agent sessions), newest first. No message bodies: only the
   * place label of the last user message is derived for the list.
   */
  async listMine(
    userId: string,
    opts: { limit?: number } = {},
  ): Promise<Array<{
    _id: Types.ObjectId;
    title: string;
    updatedAt?: Date;
    projectId?: Types.ObjectId;
    customerId?: Types.ObjectId;
    lastPlaceLabel?: string;
  }>> {
    if (!Types.ObjectId.isValid(userId)) throw new BadRequestException('Invalid user id');
    const docs = await this.chatModel
      .find(
        { userId: new Types.ObjectId(userId), ideAgent: { $ne: true }, archived: { $ne: true } },
        {
          title: 1, updatedAt: 1, projectId: 1, customerId: 1, ideAgent: 1,
          'messages.role': 1, 'messages.place.projectId': 1, 'messages.place.customerId': 1, 'messages.place.label': 1,
        },
      )
      .sort({ updatedAt: -1 })
      .lean()
      .exec();
    // The same user may call through a narrowed key/grant: legacy sessions of
    // owners outside its scope are left out (as listSessions refuses them).
    // Filtered here rather than in the query, so the limit counts what is shown.
    const actor = RequestContext.getUser();
    const visible = actor
      ? docs.filter((d) => actorCanSeeOwner(actor, { projectId: d.projectId, customerId: d.customerId }))
      : docs;
    const page = opts.limit && opts.limit > 0 ? visible.slice(0, opts.limit) : visible;
    return page.map((d) => {
      let lastPlaceLabel: string | undefined;
      for (let i = (d.messages?.length ?? 0) - 1; i >= 0; i--) {
        const m = d.messages[i];
        if (m.role === 'user') {
          // The label names the place: only for places the actor may see.
          lastPlaceLabel = placeVisible(m.place) ? m.place?.label : undefined;
          break;
        }
      }
      return {
        _id: d._id,
        title: visibleSessionTitle(d),
        updatedAt: d.updatedAt,
        projectId: d.projectId,
        customerId: d.customerId,
        lastPlaceLabel,
      };
    });
  }

  /**
   * Title a fresh session after its first question — only while the title
   * still has the `defaultTitle()` form, so a user-chosen title survives.
   */
  async autoTitle(id: string, firstUserContent: string): Promise<void> {
    assertSafeCascadeId(id, 'sessionId');
    const flat = firstUserContent.replace(/\s*[\r\n]+\s*/g, ' ').trim();
    if (!flat) return;
    // At most 60 chars including the ellipsis (matches the spec example).
    const title = flat.length > 60 ? `${flat.slice(0, 59).trimEnd()}…` : flat;
    await this.chatModel
      .updateOne({ _id: new Types.ObjectId(id), title: DEFAULT_TITLE_RE }, { $set: { title } })
      .exec();
  }

  /**
   * Remove the turns asked from one project/customer out of every non-IDE
   * session — dock sessions and legacy sessions continued from that place —
   * (their content must not outlive the entity). When the session's first
   * question goes, so does a title derived from it: the default title comes
   * back. Returns the number of changed sessions.
   */
  async removePlaceTurns(kind: 'project' | 'customer', id: string): Promise<number> {
    assertSafeCascadeId(id, `${kind}Id`);
    const field = kind === 'project' ? 'projectId' : 'customerId';
    const oid = new Types.ObjectId(id);
    const sessions = await this.chatModel
      .find({
        [`messages.place.${field}`]: oid,
        ideAgent: { $ne: true },
      })
      .exec();
    let changed = 0;
    for (const session of sessions) {
      const drop = new Set<number>();
      for (const turn of turnsOf(session.messages)) {
        if (turn.place?.[field]?.toString() !== id) continue;
        for (let i = turn.start; i <= turn.end; i++) drop.add(i);
      }
      if (drop.size === 0) continue;
      const firstQuestion = session.messages.findIndex((m) => m.role === 'user');
      if (firstQuestion >= 0 && drop.has(firstQuestion)) session.title = this.defaultTitle();
      session.messages = session.messages.filter((_, i) => !drop.has(i));
      await session.save();
      changed++;
    }
    return changed;
  }

  /**
   * Find a session by id. If userId is provided, the session must be owned by
   * that user — otherwise NotFoundException is thrown (same response as
   * "doesn't exist" so we don't leak existence to other users).
   */
  async findById(id: string, userId?: string): Promise<ChatSessionDocument> {
    const session = await this.chatModel.findById(id).exec();
    if (!session) throw new NotFoundException(`Chat session ${id} not found`);
    if (userId && session.userId?.toString() !== userId) {
      throw new NotFoundException(`Chat session ${id} not found`);
    }
    // The user's own session, but used through a key/scope narrowed below the
    // session's owner: the RAG context and tools would leave that scope.
    assertOwnerInScope(session, `Chat session ${id}`);
    return session;
  }

  async appendMessage(
    id: string,
    input: AppendMessageInput,
    userId?: string,
  ): Promise<ChatSessionDocument> {
    return this.appendMessages(id, [input], userId);
  }

  async appendMessages(
    id: string,
    inputs: AppendMessageInput[],
    userId?: string,
  ): Promise<ChatSessionDocument> {
    if (inputs.length === 0) {
      return this.findById(id, userId);
    }
    const payloads = inputs.map((input) => {
      const payload: Partial<ChatMessage> = {
        role: input.role,
        content: input.content,
        timestamp: new Date(),
      };
      if (input.contextUsed && input.contextUsed.length > 0) {
        payload.contextUsed = input.contextUsed;
      }
      if (input.toolCalls && input.toolCalls.length > 0) {
        payload.toolCalls = input.toolCalls;
      }
      if (input.attachments && input.attachments.length > 0) {
        payload.attachments = input.attachments;
      }
      if (input.codeRefs && input.codeRefs.length > 0) {
        payload.codeRefs = input.codeRefs;
      }
      if (input.metrics) {
        payload.metrics = input.metrics;
      }
      if (input.place) {
        payload.place = input.place;
      }
      return payload;
    });
    const filter: Record<string, unknown> = { _id: id };
    if (userId) filter.userId = userId;
    const session = await this.chatModel
      .findOneAndUpdate(filter, { $push: { messages: { $each: payloads } } }, { new: true })
      .exec();
    if (!session) throw new NotFoundException(`Chat session ${id} not found`);
    this.emit(session.projectId?.toString() || null, id, 'updated', session.userId?.toString(), undefined, session.customerId?.toString() || null);
    return session;
  }

  async updateTitle(id: string, title: string, userId?: string): Promise<ChatSessionDocument> {
    const trimmed = title.trim();
    if (!trimmed) throw new BadRequestException('title cannot be empty');
    // Same owner and scope check as reading the session: a key narrowed below
    // the session's owner may not rename it either.
    await this.findById(id, userId);
    const filter: Record<string, unknown> = { _id: id };
    if (userId) filter.userId = userId;
    const session = await this.chatModel
      .findOneAndUpdate(filter, { title: trimmed }, { new: true })
      .exec();
    if (!session) throw new NotFoundException(`Chat session ${id} not found`);
    this.emit(session.projectId?.toString() || null, id, 'updated', session.userId?.toString(), undefined, session.customerId?.toString() || null);
    return session;
  }

  async deleteSession(id: string, userId?: string): Promise<void> {
    // Same owner and scope check as reading the session: a key narrowed below
    // the session's owner may not delete it either (foreign owner -> 404,
    // out of scope -> 403). Dock sessions carry no project/customer and pass.
    await this.findById(id, userId);
    const filter: Record<string, unknown> = { _id: id };
    if (userId) filter.userId = userId;
    const deleted = await this.chatModel.findOneAndDelete(filter).exec();
    if (!deleted) throw new NotFoundException(`Chat session ${id} not found`);
    this.emit(deleted.projectId?.toString() || null, id, 'deleted', deleted.userId?.toString(), undefined, deleted.customerId?.toString() || null);
  }

  async removeByProject(projectId: string): Promise<number> {
    assertSafeCascadeId(projectId, 'projectId');
    const result = await this.chatModel.deleteMany({ projectId }).exec();
    return result.deletedCount ?? 0;
  }

  /**
   * IDE agent sessions of one workspace (command output, file text). They are
   * hidden from the ChatDock, so without this they would linger unreachable
   * once their workspace is gone.
   */
  async removeByWorkspace(workspaceId: string): Promise<number> {
    assertSafeCascadeId(workspaceId, 'workspaceId');
    const result = await this.chatModel
      .deleteMany({ workspaceId: new Types.ObjectId(workspaceId), ideAgent: true })
      .exec();
    return result.deletedCount ?? 0;
  }

  @OnEvent(PROJECT_CHANGED)
  async onProjectChange(event: ProjectChangeEvent): Promise<void> {
    if (event.action !== 'deleted' || !event.entityId) return;
    if (event.entity === 'workspace') {
      await this.onWorkspaceDeleted(event.entityId);
      return;
    }
    if (event.entity === 'customer') {
      await this.cascadePlaceTurns('customer', event.entityId);
      return;
    }
    if (event.entity !== 'project') return;
    await this.cascadePlaceTurns('project', event.entityId);
    try {
      const removed = await this.removeByProject(event.entityId);
      if (removed > 0) {
        this.logger.log(`Cascade-deleted ${removed} chat session(s) for project ${event.entityId}`);
      }
    } catch (err: unknown) {
      this.logger.warn(
        `Cascade delete failed for project ${event.entityId}: ${errorMessage(err)}`,
      );
    }
  }

  private async cascadePlaceTurns(kind: 'project' | 'customer', id: string): Promise<void> {
    try {
      const changed = await this.removePlaceTurns(kind, id);
      if (changed > 0) {
        this.logger.log(`Removed ${kind} ${id} turns from ${changed} chat session(s)`);
      }
    } catch (err: unknown) {
      this.logger.warn(`Place turn cascade failed for ${kind} ${id}: ${errorMessage(err)}`);
    }
  }

  private async onWorkspaceDeleted(workspaceId: string): Promise<void> {
    try {
      const removed = await this.removeByWorkspace(workspaceId);
      if (removed > 0) {
        this.logger.log(`Cascade-deleted ${removed} IDE agent session(s) for workspace ${workspaceId}`);
      }
    } catch (err: unknown) {
      this.logger.warn(`Cascade delete failed for workspace ${workspaceId}: ${errorMessage(err)}`);
    }
  }

  private emit(
    projectId: string | null,
    entityId: string,
    action: ProjectChangeEvent['action'],
    userId?: string,
    summary?: string,
    customerId?: string | null,
  ) {
    this.eventEmitter.emit(PROJECT_CHANGED, {
      projectId,
      customerId,
      entity: 'chat',
      action,
      entityId,
      summary,
      userId,
    });
  }

  private defaultTitle(): string {
    return `Chat ${new Date().toLocaleString('de-DE', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    })}`;
  }
}
