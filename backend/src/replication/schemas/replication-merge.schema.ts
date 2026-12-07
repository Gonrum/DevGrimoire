import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';

export type ReplicationMergeDocument = HydratedDocument<ReplicationMerge>;

/**
 * Business-key merges and refused merges (M-41). One row per decision.
 *
 *  - `rekeyed`:    the local container was moved to the winning (incoming) id
 *  - `kept-local`: the local container won; the incoming id is an alias of it
 *  - `conflict`:   a namesake exists but is not opted in for inbound — nothing
 *                  merged, the incoming container was refused
 *
 * Rows with `alias: true` remap later references from `fromId` to `toId`
 * (both `rekeyed` and `kept-local` produce one). Instance-local, never
 * replicated (`replication_*` prefix).
 */
@Schema({ timestamps: true, collection: 'replication_merges' })
export class ReplicationMerge {
  @Prop({ required: true, enum: ['project', 'customer'] })
  kind: string;

  @Prop({ required: true, enum: ['rekeyed', 'kept-local', 'conflict'] })
  action: string;

  /** The id that disappears (rekeyed: local loser; kept-local: incoming loser;
   *  conflict: the refused incoming id). */
  @Prop({ required: true })
  fromId: string;

  /** The id that stays (for `conflict`: the local namesake). */
  @Prop({ required: true })
  toId: string;

  @Prop({ default: false })
  alias: boolean;

  @Prop({ default: '' })
  name: string;

  @Prop({ default: '' })
  reason: string;

  @Prop({ type: String, default: null })
  peerInstanceId: string | null;

  createdAt?: Date;
  updatedAt?: Date;
}

export const ReplicationMergeSchema = SchemaFactory.createForClass(ReplicationMerge);
ReplicationMergeSchema.index(
  { kind: 1, fromId: 1 },
  { unique: true, partialFilterExpression: { alias: true } },
);
ReplicationMergeSchema.index({ createdAt: -1 });
