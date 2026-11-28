import { randomUUID } from "node:crypto";
import { decideCarryOver, isDocumentType, toExtractedValues } from "@lomi/core";
import { AttemptOutcome, Prisma, type PrismaClient } from "@lomi/db";
import { ZodError } from "zod";
import { type DebugContext, type Extractor, ExtractionError, type LlmExtraction } from "./llm.js";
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
    private readonly extractor: Extractor,
    private readonly options: ExtractionOptions,
  ) {}

  async process(versionId: string): Promise<ProcessResult> {
    const { leaseMs, maxAttempts } = this.options;
    const claimToken = await this.versions.claim(versionId, leaseMs, maxAttempts);
    if (!claimToken) return "skipped";

    const startedAt = new Date();
    const stopRenewing = this.keepLeaseAlive(versionId, claimToken);
    // Kept outside the try so a failure at any later step can still store what was produced.
    let parsedText: string | undefined;
    let llm: LlmExtraction | undefined;
    try {
      const { pdf, document, documentId, versionNo } =
        await this.versions.findForExtraction(versionId);
      if (!isDocumentType(document.type)) {
        throw new Error(`Unknown document type "${document.type}".`);
      }
      parsedText = await this.parsePdf(pdf);
      // A scanned PDF has no text layer. Without this check the LLM would be paid to report
      // every field not found, and the version would look extracted with all gaps, hiding the
      // real reason.
      if (parsedText.trim() === "") {
        throw new Error("The PDF has no extractable text (a scanned image?). OCR isn't supported.");
      }
      llm = await this.extractor.extract(document.type, parsedText);
      const values = toExtractedValues(document.type, parsedText, llm.output).map((value) => ({
        id: randomUUID(),
        ...value,
      }));

      const { model, prompt, rawResponse } = llm;
      const text = parsedText;
      // Values and carried reviews commit with the status change, inside the same claim-token
      // fence: a run that lost its claim or was superseded writes neither.
      await this.prisma.$transaction(async (tx) => {
        if (!(await this.versions.markExtracted(versionId, claimToken, text, tx))) {
          throw new LeaseLostError();
        }
        await this.versions.recordAttempt(
          { versionId, outcome: AttemptOutcome.succeeded, startedAt, model, prompt, rawResponse },
          tx,
        );
        await this.versions.createValues(versionId, values, tx);

        const previous = await this.versions.findCarryOverSource(documentId, versionNo, tx);
        const carried = values.flatMap((value) => {
          const source = previous.find((p) => p.field === value.field);
          const review = decideCarryOver(
            source && { ...source, review: source.reviews[0] ?? null },
            value,
            text,
          );
          return review ? [{ valueId: value.id, review }] : [];
        });
        await this.versions.createCarriedReviews(carried, tx);
      });
      return "extracted";
    } catch (err) {
      if (err instanceof LeaseLostError) return "skipped";
      // Not a failure of this document: Postgres went away (e.g. a whole-stack restart). Marking
      // the version failed would need a manual retry for nothing; leaving it lets the lease
      // expire and the reconciler reclaim it. The attempt cap still bounds repeated drops.
      if (isDatabaseUnavailable(err)) {
        console.warn(`database unavailable during version ${versionId}; leaving it to the lease`);
        return "skipped";
      }
      return await this.recordFailure(versionId, claimToken, startedAt, err, parsedText, llm);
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
    parsedText: string | undefined,
    llm: LlmExtraction | undefined,
  ): Promise<ProcessResult> {
    const error = describe(cause);
    const debug: DebugContext =
      cause instanceof ExtractionError
        ? cause.debug
        : llm
          ? { model: llm.model, prompt: llm.prompt, rawResponse: llm.rawResponse }
          : {};
    try {
      await this.prisma.$transaction(async (tx) => {
        // Status first: a run that lost its lease must not log a failure against a version
        // another run now owns.
        if (!(await this.versions.markFailed(versionId, claimToken, error, parsedText, tx))) {
          throw new LeaseLostError();
        }
        await this.versions.recordAttempt(
          { versionId, outcome: AttemptOutcome.failed, startedAt, error, ...debug },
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

// Prisma errors meaning the database was unreachable or the connection went away; nothing about
// the document itself. P2028 (transaction API error) is deliberately not here: it is also raised
// for our own transaction timeouts, which are real failures.
const CONNECTION_LOST_CODES = new Set([
  "P1001", // can't reach the database server
  "P1002", // reached it, but timed out
  "P1008", // operations timed out
  "P1017", // server closed the connection (verified: a dropped connection mid-transaction)
  "P2024", // timed out waiting for a connection from the pool
]);

export function isDatabaseUnavailable(err: unknown): boolean {
  if (err instanceof Prisma.PrismaClientInitializationError) return true;
  return err instanceof Prisma.PrismaClientKnownRequestError && CONNECTION_LOST_CODES.has(err.code);
}

function describe(cause: unknown): string {
  // A schema mismatch's full issue list lives in the stored raw response; the version only
  // needs a readable reason.
  if (cause instanceof ZodError) return "The model's output did not have the expected structure.";
  return cause instanceof Error ? cause.message : String(cause);
}
