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
    const stopRenewing = this.keepLeaseAlive(versionId, claimToken);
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
      return await this.recordFailure(versionId, claimToken, startedAt, err);
    } finally {
      stopRenewing();
    }
  }

  // A short lease keeps recovery after a crash fast; renewing it while we're alive keeps a
  // slow-but-healthy LLM call from being reclaimed. Renewing at a third of the lease tolerates
  // one missed renewal. A lost lease needs no action here: the terminal writes are fenced.
  private keepLeaseAlive(versionId: string, claimToken: string): () => void {
    const { leaseMs } = this.options;
    const timer = setInterval(() => {
      this.versions
        .renewLease(versionId, claimToken, leaseMs)
        .then((renewed) => {
          if (!renewed) console.warn(`lease lost for version ${versionId}`);
        })
        .catch((err: unknown) => console.error(`lease renewal failed for ${versionId}`, err));
    }, leaseMs / 3);
    return () => clearInterval(timer);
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
