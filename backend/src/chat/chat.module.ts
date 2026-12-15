import { forwardRef, Logger, Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { ChatSession, ChatSessionSchema } from './schemas/chat-session.schema';
import { ChatActivity, ChatActivitySchema } from './schemas/chat-activity.schema';
import { User, UserSchema } from '../auth/schemas/user.schema';
import { ChatService } from './chat.service';
import { ChatLlmService } from './chat-llm.service';
import { ChatContextService } from './chat-context.service';
import { ChatToolsService } from './chat-tools';
import { WorkspaceAgentTools } from './workspace-agent-tools';
import { ChatActivityService } from './chat-activity.service';
import { ChatController } from './chat.controller';
import { ChatActivityController } from './chat-activity.controller';
import { EncryptionService } from '../common/encryption.service';
import { SettingsModule } from '../settings/settings.module';
import { RagModule } from '../rag/rag.module';
import { TodosModule } from '../todos/todos.module';
import { MilestonesModule } from '../milestones/milestones.module';
import { ChangelogModule } from '../changelog/changelog.module';
import { KnowledgeModule } from '../knowledge/knowledge.module';
import { ResearchModule } from '../research/research.module';
import { ManualsModule } from '../manuals/manuals.module';
import { SessionsModule } from '../sessions/sessions.module';
import { SchemasModule } from '../schemas/schemas.module';
import { DependenciesModule } from '../dependencies/dependencies.module';
import { FeaturesModule } from '../features/features.module';
import { LogsModule } from '../logs/logs.module';
import { AttachmentsModule } from '../attachments/attachments.module';
import { MinioModule } from '../minio/minio.module';
import { WebSearchModule } from '../web-search/web-search.module';
import { WorkspacesModule } from '../workspaces/workspaces.module';
import { SnippetsModule } from '../snippets/snippets.module';
import { RecurringTasksModule } from '../recurring-tasks/recurring-tasks.module';
import { ReleasesModule } from '../releases/releases.module';
import { SoulsModule } from '../souls/souls.module';
import { CommitsModule } from '../commits/commits.module';
import { CustomersModule } from '../customers/customers.module';
import { ContactsModule } from '../contacts/contacts.module';
import { QuestionsModule } from '../questions/questions.module';
import { StacksModule } from '../stacks/stacks.module';
import { ProjectsModule } from '../projects/projects.module';
import { AgentRolesModule } from '../agent-roles/agent-roles.module';
import { BalancerModule } from '../balancer/balancer.module';
import { LlmQueueService } from '../balancer/llm-queue.service';
import { ChatTurnLocks } from './chat-turn-lock';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: ChatSession.name, schema: ChatSessionSchema },
      { name: ChatActivity.name, schema: ChatActivitySchema },
      { name: User.name, schema: UserSchema },
    ]),
    SettingsModule,
    BalancerModule,
    RagModule,
    TodosModule,
    // forwardRef because MilestonesModule imports ChatModule (symmetric with milestones.module.ts)
    forwardRef(() => MilestonesModule),
    ChangelogModule,
    KnowledgeModule,
    ResearchModule,
    ManualsModule,
    SessionsModule,
    SchemasModule,
    DependenciesModule,
    FeaturesModule,
    LogsModule,
    AttachmentsModule,
    MinioModule,
    WebSearchModule,
    WorkspacesModule,
    SnippetsModule,
    // forwardRef bricht den Cycle ChatModule → RecurringTasksModule → WorkflowsModule → ChatModule
    forwardRef(() => RecurringTasksModule),
    ReleasesModule,
    SoulsModule,
    CommitsModule,
    CustomersModule,
    ContactsModule,
    QuestionsModule,
    AgentRolesModule,
    StacksModule,
    ProjectsModule,
  ],
  controllers: [ChatController, ChatActivityController],
  providers: [
    ChatService,
    ChatLlmService,
    ChatContextService,
    ChatToolsService,
    WorkspaceAgentTools,
    ChatActivityService,
    EncryptionService,
    {
      // One running turn per chat session, on the balancer queue's Redis connection (T-561).
      provide: ChatTurnLocks,
      inject: [LlmQueueService],
      useFactory: (queue: LlmQueueService) => new ChatTurnLocks(() => queue.redis(), new Logger('ChatTurnLock')),
    },
  ],
  exports: [ChatService, ChatLlmService, ChatContextService, ChatActivityService, ChatToolsService],
})
export class ChatModule {}
