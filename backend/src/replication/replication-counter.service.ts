import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { ReplicationCounter, ReplicationCounterDocument } from './schemas/replication-counter.schema';

const COUNTER_KEY = 'replication_log';

@Injectable()
export class ReplicationCounterService {
  constructor(
    @InjectModel(ReplicationCounter.name)
    private counterModel: Model<ReplicationCounterDocument>,
  ) {}

  /**
   * Atomically increment and return the next sequence. Single writer (the log
   * writer) → contention-free and strictly increasing (rare gaps on idempotent
   * replay are harmless — see replication-log.schema.ts). upsert seeds the doc
   * on first call.
   */
  async nextSeq(): Promise<number> {
    const doc = await this.counterModel
      .findOneAndUpdate(
        { key: COUNTER_KEY },
        { $inc: { seq: 1 } },
        { new: true, upsert: true },
      )
      .exec();
    return doc.seq;
  }

  /**
   * Reserve `count` consecutive sequence numbers in one round trip and return
   * the first. Used by the backfill, which writes many entries at once.
   */
  async reserve(count: number): Promise<number> {
    const n = Math.max(1, Math.floor(count));
    const doc = await this.counterModel
      .findOneAndUpdate(
        { key: COUNTER_KEY },
        { $inc: { seq: n } },
        { new: true, upsert: true },
      )
      .exec();
    return doc.seq - n + 1;
  }
}
