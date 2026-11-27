import { type ExtractionJob, extractionJobOptions } from "@lomi/contracts";
import type { Queue } from "bullmq";
import type { ExtractionRepository } from "./repository.js";

// Rebuilds the queue from Postgres. This is what makes Redis disposable: after a FLUSHALL,
// a crash mid-extraction, or an enqueue that failed after commit, every unfinished version
// is found here and enqueued again.
export class Reconciler {
  private timer?: NodeJS.Timeout;
  private stopped = false;

  constructor(
    private readonly versions: ExtractionRepository,
    private readonly queue: Queue<ExtractionJob>,
    private readonly maxAttempts: number,
  ) {}

  async runOnce(): Promise<void> {
    const crashLooped = await this.versions.failCrashLooped(this.maxAttempts);
    if (crashLooped > 0) console.warn(`marked ${crashLooped} crash-looping version(s) failed`);

    const queued = await this.versions.findQueuedIds();
    const reclaimable = await this.versions.findReclaimable(this.maxAttempts);
    for (const versionId of queued) {
      await this.queue.add("extract", { versionId }, extractionJobOptions(versionId));
    }
    // Under an attempt-specific id: the dead worker's job for this version may still be active
    // in Redis, and an equal id would be dropped (see extractionJobOptions).
    for (const { id: versionId, attempts } of reclaimable) {
      await this.queue.add("extract", { versionId }, extractionJobOptions(versionId, attempts));
    }
    const count = queued.length + reclaimable.length;
    if (count > 0) console.log(`reconciler enqueued ${count} version(s)`);
  }

  start(intervalMs: number): void {
    const tick = () => {
      // One failed pass (e.g. Redis or Postgres briefly down) must not stop future passes.
      this.runOnce()
        .catch((err: unknown) => console.error("reconciler pass failed", err))
        .finally(() => {
          // A pass still running when stop() is called must not schedule another.
          if (!this.stopped) this.timer = setTimeout(tick, intervalMs);
        });
    };
    tick();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
  }
}
