import { Injectable } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection } from 'mongoose';
import { rootCollection } from './replication-collections';
import { ReplicationDirection, resolveDirection } from './replication-direction.helpers';
import { ScopeSnapshot, emptySnapshot, idToHex } from './replication-scope.helpers';
import { ReplDoc } from './replication-narrow.helpers';

/**
 * Loads the per-container replication directions of THIS instance (M-41).
 *
 * One snapshot per sync phase / request: projects and customers are few
 * (hundreds), and reading them once is cheaper and more consistent than a
 * lookup per entry. Containers without any `replicationConfig` are left out —
 * absent means `off`.
 */
@Injectable()
export class ReplicationScopeService {
  constructor(@InjectConnection() private readonly connection: Connection) {}

  async snapshot(): Promise<ScopeSnapshot> {
    const db = this.connection.db;
    if (!db) return emptySnapshot();
    const [projects, customers] = await Promise.all([
      this.load(rootCollection('project')),
      this.load(rootCollection('customer')),
    ]);
    return { projects, customers };
  }

  /** Direction of one container, or null when it does not exist locally. */
  async directionOf(kind: 'project' | 'customer', id: string): Promise<ReplicationDirection | null> {
    const db = this.connection.db;
    if (!db) return null;
    const { ObjectId } = await import('mongodb');
    if (!ObjectId.isValid(id)) return null;
    const doc = await db
      .collection<ReplDoc>(rootCollection(kind))
      .findOne({ _id: new ObjectId(id) }, { projection: { replicationConfig: 1 } });
    return doc ? resolveDirection(doc.replicationConfig) : null;
  }

  private async load(collection: string): Promise<Map<string, ReplicationDirection>> {
    const db = this.connection.db;
    const map = new Map<string, ReplicationDirection>();
    if (!db) return map;
    const rows = await db
      .collection<ReplDoc>(collection)
      .find({ replicationConfig: { $exists: true } }, { projection: { replicationConfig: 1 } })
      .toArray();
    for (const row of rows) {
      const id = idToHex(row._id);
      if (!id) continue;
      const dir = resolveDirection(row.replicationConfig);
      if (dir !== 'off') map.set(id, dir);
    }
    return map;
  }
}
