import { AttemptOutcome, type PrismaClient } from "@lomi/db";
import type { ExtractionRepository } from "./repository.js";

export interface ExtractionOptions {
  leaseMs: number;
  maxAttempts: number;
}

export type ProcessResult = "extracted" | "failed" | "skipped";

class LeaseLostError extends Error {}

export class ExtractionService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly versions: ExtractionRepository,
    private readonly parsePdf: (pdf: Uint8Array) => Promise<string>,
    private readonly options: ExtractionOptions,
  ) {}

  async process(versionId: string): Promise<ProcessResult> {
    const { leaseMs, maxAttempts } = this.options;
    if (!(await this.versions.claim(versionId, leaseMs, maxAttempts))) return "skipped";

    const startedAt = new Date();
    try {
      const { pdf } = await this.versions.findForExtraction(versionId);
      const parsedText = await this.parsePdf(pdf);

      await this.prisma.$transaction(async (tx) => {
        await this.versions.recordAttempt(
          { versionId, outcome: AttemptOutcome.succeeded, startedAt },
          tx,
        );
        if (!(await this.versions.markExtracted(versionId, parsedText, tx))) {
          throw new LeaseLostError();
        }
      });
      return "extracted";
    } catch (err) {
      // Another run reclaimed this version after our lease expired and already finished;
      // its result stands and the rolled-back transaction left nothing behind.
      if (err instanceof LeaseLostError) return "skipped";

      // A failure is a state, not an exception: record it so the document shows as failed
      // and retryable. If this write fails too, the lease expiry lets the reconciler recover.
      const error = err instanceof Error ? err.message : String(err);
      await this.prisma.$transaction(async (tx) => {
        await this.versions.recordAttempt(
          { versionId, outcome: AttemptOutcome.failed, startedAt, error },
          tx,
        );
        await this.versions.markFailed(versionId, error, tx);
      });
      return "failed";
    }
  }
}
