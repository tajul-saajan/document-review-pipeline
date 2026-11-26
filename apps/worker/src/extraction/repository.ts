import { VersionStatus } from "@lomi/core";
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

export class ExtractionRepository {
  constructor(private readonly prisma: PrismaClient) {}

  // The conditional update is the lock: only one worker can move a version into `extracting`,
  // so duplicate jobs (BullMQ redelivery, reconciler re-enqueue) are harmless. An expired lease
  // can be reclaimed, but only below the attempt cap, so a crash loop ends instead of repeating.
  async claim(
    versionId: string,
    leaseMs: number,
    maxAttempts: number,
    db: DbClient = this.prisma,
  ): Promise<boolean> {
    const now = new Date();
    const { count } = await db.documentVersion.updateMany({
      where: {
        id: versionId,
        OR: [
          { status: VersionStatus.Queued },
          {
            status: VersionStatus.Extracting,
            leaseExpiresAt: { lt: now },
            attempts: { lt: maxAttempts },
          },
        ],
      },
      data: {
        status: VersionStatus.Extracting,
        leaseExpiresAt: new Date(now.getTime() + leaseMs),
        attempts: { increment: 1 },
      },
    });
    return count === 1;
  }

  findForExtraction(versionId: string, db: DbClient = this.prisma) {
    return db.documentVersion.findUniqueOrThrow({
      where: { id: versionId },
      select: { pdf: true, document: { select: { type: true } } },
    });
  }

  // Conditional on still being `extracting`: if our lease expired and another run already
  // finished, this run must not overwrite its result.
  async markExtracted(
    versionId: string,
    parsedText: string,
    db: DbClient = this.prisma,
  ): Promise<boolean> {
    const { count } = await db.documentVersion.updateMany({
      where: { id: versionId, status: VersionStatus.Extracting },
      data: {
        status: VersionStatus.Extracted,
        parsedText,
        leaseExpiresAt: null,
        lastError: null,
      },
    });
    return count === 1;
  }

  async markFailed(versionId: string, error: string, db: DbClient = this.prisma): Promise<boolean> {
    const { count } = await db.documentVersion.updateMany({
      where: { id: versionId, status: VersionStatus.Extracting },
      data: { status: VersionStatus.Failed, lastError: error, leaseExpiresAt: null },
    });
    return count === 1;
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

  async findReclaimableIds(maxAttempts: number, db: DbClient = this.prisma): Promise<string[]> {
    const rows = await db.documentVersion.findMany({
      where: {
        status: VersionStatus.Extracting,
        leaseExpiresAt: { lt: new Date() },
        attempts: { lt: maxAttempts },
      },
      select: { id: true },
    });
    return rows.map(({ id }) => id);
  }

  async failCrashLooped(maxAttempts: number, db: DbClient = this.prisma): Promise<number> {
    const { count } = await db.documentVersion.updateMany({
      where: {
        status: VersionStatus.Extracting,
        leaseExpiresAt: { lt: new Date() },
        attempts: { gte: maxAttempts },
      },
      data: {
        status: VersionStatus.Failed,
        lastError: "worker_crashed_repeatedly",
        leaseExpiresAt: null,
      },
    });
    return count;
  }
}
