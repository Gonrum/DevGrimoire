import { Injectable } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue, type RedisClient } from 'bullmq';
import { BALANCER_QUEUE, GatewayJobData, PURPOSE_PRIORITY } from './balancer.types';

@Injectable()
export class LlmQueueService {
  constructor(@InjectQueue(BALANCER_QUEUE) private readonly queue: Queue) {}

  async enqueue(data: GatewayJobData): Promise<string> {
    const job = await this.queue.add('request', data, {
      priority: PURPOSE_PRIORITY[data.purpose],
      removeOnComplete: 200,
      removeOnFail: { age: 7 * 24 * 3600, count: 20_000 },
      attempts: 3,
      backoff: { type: 'exponential', delay: 15_000 },
    });
    return String(job.id);
  }

  /** The queue's Redis connection, shared for short commands such as the chat turn lock (T-561). */
  redis(): Promise<RedisClient> {
    return this.queue.client;
  }
}
