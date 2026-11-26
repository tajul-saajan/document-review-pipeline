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

    const ids = [
      ...(await this.versions.findQueuedIds()),
      ...(await this.versions.findReclaimableIds(this.maxAttempts)),
    ];
    for (const versionId of ids) {
      await this.queue.add("extract", { versionId }, extractionJobOptions(versionId));
    }
    if (ids.length > 0) console.log(`reconciler enqueued ${ids.length} version(s)`);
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
