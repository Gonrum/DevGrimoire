import { Injectable } from '@nestjs/common';

/**
 * Serializes "allocate seq + insert" for every writer of replication_log
 * (M-41). The sync driver walks `seq > cursor` and advances past what it saw;
 * if a second writer (the backfill) reserved lower numbers but inserted them
 * after the change-stream writer inserted a higher one, the cursor would jump
 * over them and those entries would never be sent. Holding this lock across
 * allocation and insert keeps the log append-only in seq order.
 *
 * In-process only: one backend process writes the log.
 */
@Injectable()
export class ReplicationLogMutex {
  private tail: Promise<unknown> = Promise.resolve();

  runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.tail.then(fn, fn);
    // Keep the chain alive regardless of the outcome of `fn`.
    this.tail = run.catch(() => undefined);
    return run;
  }
}
