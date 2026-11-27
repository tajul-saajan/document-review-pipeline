import { type DocumentType, type ReviewAction, VersionStatus } from "@lomi/core";
import type { DbClient, PrismaClient } from "@lomi/db";

export interface NewDocument {
  id: string;
  type: DocumentType;
  title: string;
  pdf: Uint8Array<ArrayBuffer>;
}

export class DocumentRepository {
  constructor(private readonly prisma: PrismaClient) {}

  findAllWithLatestVersion(db: DbClient = this.prisma) {
    return db.document.findMany({
      // id breaks ties so documents created in the same instant keep a stable order across polls.
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      include: {
        versions: {
          orderBy: { versionNo: "desc" },
          take: 1,
          select: { id: true, versionNo: true, status: true },
        },
      },
    });
  }

  // Every value of the given versions with only its latest review, in one query however many
  // versions are asked for: the document list must not cost a query per document. The LATERAL
  // subquery uses the (value_id, seq) index to pick the last-written review per value.
  findLatestReviews(versionIds: string[], db: DbClient = this.prisma) {
    if (versionIds.length === 0) return Promise.resolve([]);
    return db.$queryRaw<
      { versionId: string; action: ReviewAction | null; carriedFromReviewId: string | null }[]
    >`
      SELECT v.version_id AS "versionId",
             r.action::text AS "action",
             r.carried_from_review_id AS "carriedFromReviewId"
      FROM extracted_values v
      LEFT JOIN LATERAL (
        SELECT action, carried_from_review_id
        FROM reviews
        WHERE value_id = v.id
        ORDER BY seq DESC
        LIMIT 1
      ) r ON true
      WHERE v.version_id = ANY(${versionIds}::uuid[])`;
  }

  findWithVersions(documentId: string, db: DbClient = this.prisma) {
    return db.document.findUnique({
      where: { id: documentId },
      select: {
        id: true,
        type: true,
        title: true,
        versions: {
          orderBy: { versionNo: "asc" },
          select: { id: true, versionNo: true, status: true, lastError: true, createdAt: true },
        },
      },
    });
  }

  async findParsedText(versionId: string, db: DbClient = this.prisma): Promise<string | null> {
    const version = await db.documentVersion.findUnique({
      where: { id: versionId },
      select: { parsedText: true },
    });
    return version?.parsedText ?? null;
  }

  // Each value with only its latest review: reviews are append-only and the newest is in force.
  findValuesWithLatestReview(versionId: string, db: DbClient = this.prisma) {
    return db.extractedValue.findMany({
      where: { versionId },
      include: { reviews: { orderBy: { seq: "desc" }, take: 1 } },
    });
  }

  // A nested create is a single atomic statement: a document never exists without version 1.
  async createWithFirstVersion({ id, type, title, pdf }: NewDocument, db: DbClient = this.prisma) {
    const {
      versions: [version],
    } = await db.document.create({
      data: { id, type, title, versions: { create: { versionNo: 1, pdf } } },
      select: { versions: { select: { id: true, versionNo: true, status: true } } },
    });
    return version!;
  }

  // Re-queues the current version if, and only if, it is `failed`. Takes the same row lock as
  // createNextVersion, so a retry can't re-queue a version that a concurrent upload has just made
  // non-current (failed versions aren't superseded, so it would otherwise be extracted for
  // nothing). The status condition makes a double submit a no-op. Attempts reset to 0 so earlier
  // ordinary failures never count towards the crash-loop cap; past attempt rows stay as history.
  async retryCurrentVersion(documentId: string) {
    return this.prisma.$transaction(async (tx) => {
      const [document] = await tx.$queryRaw<{ id: string; type: string; title: string }[]>`
        SELECT id, type, title FROM documents WHERE id = ${documentId} FOR UPDATE`;
      if (!document) return { outcome: "not_found" as const };

      const current = await tx.documentVersion.findFirst({
        where: { documentId },
        orderBy: { versionNo: "desc" },
        select: { id: true, versionNo: true, status: true },
      });
      if (!current) return { outcome: "not_found" as const };

      const { count } = await tx.documentVersion.updateMany({
        where: { id: current.id, status: VersionStatus.Failed },
        data: {
          status: VersionStatus.Queued,
          attempts: 0,
          lastError: null,
          leaseExpiresAt: null,
          claimToken: null,
        },
      });
      if (count === 0) return { outcome: "not_retryable" as const, status: current.status };
      return {
        outcome: "retried" as const,
        document,
        versionId: current.id,
        versionNo: current.versionNo,
      };
    });
  }

  // One atomic operation, serialised per document by locking its row: concurrent uploads for the
  // same document queue up here and each gets the next version number, instead of racing for it.
  // Any earlier version still waiting or running is superseded in the same transaction, and its
  // claim token is cleared so an in-flight worker run can no longer write to it.
  // Returns null if the document doesn't exist.
  async createNextVersion(documentId: string, pdf: Uint8Array<ArrayBuffer>) {
    return this.prisma.$transaction(async (tx) => {
      const [document] = await tx.$queryRaw<{ id: string; type: string; title: string }[]>`
        SELECT id, type, title FROM documents WHERE id = ${documentId} FOR UPDATE`;
      if (!document) return null;

      const { _max } = await tx.documentVersion.aggregate({
        where: { documentId },
        _max: { versionNo: true },
      });
      await tx.documentVersion.updateMany({
        where: {
          documentId,
          status: { in: [VersionStatus.Queued, VersionStatus.Extracting] },
        },
        data: { status: VersionStatus.Superseded, claimToken: null, leaseExpiresAt: null },
      });
      const version = await tx.documentVersion.create({
        data: { documentId, versionNo: (_max.versionNo ?? 0) + 1, pdf },
        select: { id: true, versionNo: true, status: true },
      });
      return { document, version };
    });
  }
}
