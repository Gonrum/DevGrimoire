import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';
import { GitRepositorySchema, GitRepository } from '../../commits/schemas/git-repository.schema';

export class ProjectComponent {
  name: string;
  version: string;
  path?: string;
}

export type ProjectDocument = HydratedDocument<Project>;

@Schema({ timestamps: true })
export class Project {
  @Prop({ required: true, unique: true })
  name: string;

  @Prop()
  path: string;

  @Prop()
  description: string;

  @Prop({ type: [String], default: [] })
  techStack: string[];

  @Prop({ type: [String], default: [] })
  tags: string[];

  @Prop()
  repository: string;

  @Prop({ default: true })
  active: boolean;

  @Prop({ default: false })
  favorite: boolean;

  @Prop()
  instructions: string;

  @Prop({ type: [{ name: String, version: String, path: String }], default: [] })
  components: ProjectComponent[];

  @Prop({ default: '{type}-{n}' })
  todoNumberFormat: string;

  @Prop({ default: '{type}-{n}' })
  milestoneNumberFormat: string;

  @Prop({ type: [GitRepositorySchema], default: [] })
  gitRepositories: GitRepository[];

  /**
   * Replication opt-in per project. `direction` is the authoritative value
   * (off/push/pull/both, seen from this instance, M-41); `enabled` is derived
   * (`direction !== 'off'`) and kept for older peers and existing queries.
   * A document without `direction` is read from `enabled` (true = both).
   * Default is implicit (undefined = not replicated) so the feature never
   * leaks data from existing installations. Instance-local: replication
   * never overwrites it.
   */
  @Prop({
    type: {
      enabled: { type: Boolean, default: false },
      direction: { type: String, enum: ['off', 'push', 'pull', 'both'] },
      _id: false,
    },
    default: undefined,
  })
  replicationConfig?: { enabled: boolean; direction?: 'off' | 'push' | 'pull' | 'both' };

  // `timestamps: true` legt diese Felder zur Laufzeit an, deklariert sie aber
  // nicht am Typ — Leser brauchten dafür `as unknown as { createdAt?: Date }`.
  createdAt?: Date;
  updatedAt?: Date;
}

export const ProjectSchema = SchemaFactory.createForClass(Project);
ProjectSchema.index({ active: 1, updatedAt: -1 });
