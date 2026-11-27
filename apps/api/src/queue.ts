import { EXTRACTION_QUEUE, type ExtractionJob, extractionJobOptions } from "@lomi/contracts";
import { Queue } from "bullmq";
import type { Redis } from "ioredis";

export interface JobQueue {
  enqueue(versionId: string): Promise<boolean>;
}

// Enqueueing after commit is only a fast path: the version is already `queued` in Postgres and
// the worker's reconciler picks it up within seconds if this fails. So it never throws and is
// time-boxed, and a Redis outage can neither fail nor slow an upload.
export class ExtractionQueue implements JobQueue {
  private readonly queue: Queue<ExtractionJob>;

  constructor(
    private readonly connection: Redis,
    private readonly timeoutMs = 2_000,
  ) {
    this.queue = new Queue<ExtractionJob>(EXTRACTION_QUEUE, { connection });
    // Unhandled `error` events would crash the process; ioredis reconnects on its own.
    this.queue.on("error", (err) => console.error("queue redis error", err.message));
  }

  async enqueue(versionId: string): Promise<boolean> {
    // BullMQ waits for the connection to become ready before sending, so with Redis down since
    // startup every add would sit out the full timeout. Skip straight to the reconciler path;
    // once ioredis reconnects the status is "ready" again and the fast path resumes.
    if (this.connection.status !== "ready") {
      console.warn(
        `enqueue skipped for version ${versionId} (redis ${this.connection.status}), reconciler will pick it up`,
      );
      return false;
    }

    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`timed out after ${this.timeoutMs}ms`)),
        this.timeoutMs,
      );
    });
    try {
      await Promise.race([
        this.queue.add("extract", { versionId }, extractionJobOptions(versionId)),
        timeout,
      ]);
      return true;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.warn(
        `enqueue failed for version ${versionId}, reconciler will pick it up: ${reason}`,
      );
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  close(): Promise<void> {
    return this.queue.close();
  }
}
