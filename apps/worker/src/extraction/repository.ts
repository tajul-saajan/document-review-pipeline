import { randomUUID } from "node:crypto";
import { type CarriableReview, type ExtractedValue, VersionStatus } from "@lomi/core";
import type { AttemptOutcome, DbClient, Prisma, PrismaClient } from "@lomi/db";

export interface AttemptRecord {
  versionId: string;
  outcome: AttemptOutcome;
  startedAt: Date;
  model?: string;
  prompt?: string;
  rawResponse?: Prisma.InputJsonValue;
  error?: string;
}

// The two branches below must partition every expired lease: a version matching neither
// would sit in `extracting` forever. Deriving both from one fragment keeps them in step.
function expiredLease(now: Date) {
  return {
    status: VersionStatus.Extracting,
    leaseExpiresAt: { lt: now },
  } satisfies Prisma.DocumentVersionWhereInput;
}

function reclaimable(now: Date, maxAttempts: number): Prisma.DocumentVersionWhereInput {
  return { ...expiredLease(now), attempts: { lt: maxAttempts } };
}

function crashLooped(now: Date, maxAttempts: number): Prisma.DocumentVersionWhereInput {
  return { ...expiredLease(now), attempts: { gte: maxAttempts } };
}

export class ExtractionRepository {
  constructor(private readonly prisma: PrismaClient) {}

  // The conditional update is the lock: only one worker can move a version into `extracting`,
  // so duplicate jobs (BullMQ redelivery, reconciler re-enqueue) are harmless. An expired lease
  // can be reclaimed, but only below the attempt cap, so a crash loop ends instead of repeating.
  // Returns the claim token every later write must present, or null if not claimed.
  async claim(
    versionId: string,
    leaseMs: number,
    maxAttempts: number,
    db: DbClient = this.prisma,
  ): Promise<string | null> {
    const now = new Date();
    const claimToken = randomUUID();
    const { count } = await db.documentVersion.updateMany({
      where: {
        id: versionId,
        OR: [{ status: VersionStatus.Queued }, reclaimable(now, maxAttempts)],
      },
      data: {
        status: VersionStatus.Extracting,
        leaseExpiresAt: new Date(now.getTime() + leaseMs),
        attempts: { increment: 1 },
        claimToken,
      },
    });
    return count === 1 ? claimToken : null;
  }

  async renewLease(
    versionId: string,
    claimToken: string,
    leaseMs: number,
    db: DbClient = this.prisma,
  ): Promise<boolean> {
    const { count } = await db.documentVersion.updateMany({
      where: { id: versionId, claimToken, status: VersionStatus.Extracting },
      data: { leaseExpiresAt: new Date(Date.now() + leaseMs) },
    });
    return count === 1;
  }

  findForExtraction(versionId: string, db: DbClient = this.prisma) {
    return db.documentVersion.findUniqueOrThrow({
      where: { id: versionId },
      select: {
        pdf: true,
        documentId: true,
        versionNo: true,
        document: { select: { type: true } },
      },
    });
  }

  // Values of the latest earlier *extracted* version (superseded and failed ones have nothing
  // reviewed to carry), each with only its latest review. Reviews on that version are frozen once
  // a newer version exists (the API refuses them), so reading them here is stable.
  async findCarryOverSource(
    documentId: string,
    beforeVersionNo: number,
    db: DbClient = this.prisma,
  ) {
    const previous = await db.documentVersion.findFirst({
      where: {
        documentId,
        versionNo: { lt: beforeVersionNo },
        status: VersionStatus.Extracted,
      },
      orderBy: { versionNo: "desc" },
      select: {
        values: {
          select: {
            field: true,
            value: true,
            currency: true,
            evidence: true,
            reviews: {
              orderBy: { seq: "desc" },
              take: 1,
              select: {
                id: true,
                action: true,
                correctedValue: true,
                correctedCurrency: true,
                note: true,
              },
            },
          },
        },
      },
    });
    return previous?.values ?? [];
  }

  async createCarriedReviews(
    reviews: { valueId: string; review: CarriableReview }[],
    db: DbClient = this.prisma,
  ): Promise<void> {
    if (reviews.length === 0) return;
    await db.review.createMany({
      data: reviews.map(
        ({ valueId, review: { id, action, correctedValue, correctedCurrency, note } }) => ({
          valueId,
          action,
          correctedValue,
          correctedCurrency,
          note,
          carriedFromReviewId: id,
        }),
      ),
    });
  }

  // Both terminal writes are fenced by the claim token: if our lease expired and another run
  // reclaimed the version, these match nothing, whether that run is still going or done.
  async markExtracted(
    versionId: string,
    claimToken: string,
    parsedText: string,
    db: DbClient = this.prisma,
  ): Promise<boolean> {
    const { count } = await db.documentVersion.updateMany({
      where: { id: versionId, claimToken, status: VersionStatus.Extracting },
      data: {
        status: VersionStatus.Extracted,
        parsedText,
        leaseExpiresAt: null,
        claimToken: null,
        lastError: null,
      },
    });
    return count === 1;
  }

  // parsedText is kept when parsing succeeded but a later step failed, so the failure can be
  // debugged against exactly the text the LLM saw.
  async markFailed(
    versionId: string,
    claimToken: string,
    error: string,
    parsedText?: string,
    db: DbClient = this.prisma,
  ): Promise<boolean> {
    const { count } = await db.documentVersion.updateMany({
      where: { id: versionId, claimToken, status: VersionStatus.Extracting },
      data: {
        status: VersionStatus.Failed,
        lastError: error,
        parsedText,
        leaseExpiresAt: null,
        claimToken: null,
      },
    });
    return count === 1;
  }

  // No skipDuplicates: inserting values twice for one version means two runs both thought they
  // owned it, and the transaction must fail rather than quietly keep the first set.
  // Ids are chosen by the caller so carried reviews can reference the new values in the same
  // transaction (createMany doesn't return them).
  async createValues(
    versionId: string,
    values: (ExtractedValue & { id: string })[],
    db: DbClient = this.prisma,
  ): Promise<void> {
    await db.extractedValue.createMany({
      data: values.map((value) => ({ versionId, ...value })),
    });
  }

  async recordAttempt(
    { versionId, outcome, startedAt, model, prompt, rawResponse, error }: AttemptRecord,
    db: DbClient = this.prisma,
  ): Promise<void> {
    await db.extractionAttempt.create({
      data: { versionId, outcome, startedAt, model, prompt, rawResponse, error },
    });
  }

  async findQueuedIds(db: DbClient = this.prisma): Promise<string[]> {
    const rows = await db.documentVersion.findMany({
      where: { status: VersionStatus.Queued },
      select: { id: true },
    });
    return rows.map(({ id }) => id);
  }

  // With the attempt count, so the reconciler can enqueue the reclaim under its own job id.
  findReclaimable(
    maxAttempts: number,
    db: DbClient = this.prisma,
  ): Promise<{ id: string; attempts: number }[]> {
    return db.documentVersion.findMany({
      where: reclaimable(new Date(), maxAttempts),
      select: { id: true, attempts: true },
    });
  }

  // Also writes a failed attempt row so the version's history explains the failure; the
  // crashed runs themselves never got to record anything. Per version, so the status change
  // and its attempt row commit together.
  async failCrashLooped(maxAttempts: number): Promise<number> {
    const now = new Date();
    const error = "worker_crashed_repeatedly";
    const candidates = await this.prisma.documentVersion.findMany({
      where: crashLooped(now, maxAttempts),
      select: { id: true },
    });

    let failed = 0;
    for (const { id } of candidates) {
      await this.prisma.$transaction(async (tx) => {
        const { count } = await tx.documentVersion.updateMany({
          where: { id, ...crashLooped(now, maxAttempts) },
          data: {
            status: VersionStatus.Failed,
            lastError: error,
            leaseExpiresAt: null,
            claimToken: null,
          },
        });
        if (count === 0) return;
        await this.recordAttempt({ versionId: id, outcome: "failed", startedAt: now, error }, tx);
        failed += 1;
      });
    }
    return failed;
  }
}
