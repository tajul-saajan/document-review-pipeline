import { AttemptOutcome, type PrismaClient } from "@lomi/db";
import type { ExtractionRepository } from "./repository.js";

export interface ExtractionOptions {
  leaseMs: number;
  maxAttempts: number;
}

export type ProcessResult = "extracted" | "failed" | "skipped";

// Thrown inside a transaction to roll it back when our claim is no longer the current one.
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
    const claimToken = await this.versions.claim(versionId, leaseMs, maxAttempts);
    if (!claimToken) return "skipped";

    const startedAt = new Date();
    try {
      const { pdf } = await this.versions.findForExtraction(versionId);
      const parsedText = await this.parsePdf(pdf);

      await this.prisma.$transaction(async (tx) => {
        if (!(await this.versions.markExtracted(versionId, claimToken, parsedText, tx))) {
          throw new LeaseLostError();
        }
        await this.versions.recordAttempt(
          { versionId, outcome: AttemptOutcome.succeeded, startedAt },
          tx,
        );
      });
      return "extracted";
    } catch (err) {
      if (err instanceof LeaseLostError) return "skipped";
      return this.recordFailure(versionId, claimToken, startedAt, err);
    }
  }

  // A failure is a state, not an exception: the document shows as failed and retryable.
  // If this write fails too, the lease expiry lets the reconciler recover the version.
  private async recordFailure(
    versionId: string,
    claimToken: string,
    startedAt: Date,
    cause: unknown,
  ): Promise<ProcessResult> {
    const error = cause instanceof Error ? cause.message : String(cause);
    try {
      await this.prisma.$transaction(async (tx) => {
        // Status first: a run that lost its lease must not log a failure against a version
        // another run now owns.
        if (!(await this.versions.markFailed(versionId, claimToken, error, tx))) {
          throw new LeaseLostError();
        }
        await this.versions.recordAttempt(
          { versionId, outcome: AttemptOutcome.failed, startedAt, error },
          tx,
        );
      });
      return "failed";
    } catch (err) {
      if (err instanceof LeaseLostError) return "skipped";
      throw err;
    }
  }
}
