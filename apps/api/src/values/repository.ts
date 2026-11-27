import { type ReviewAction, VersionStatus } from "@lomi/core";
import type { PrismaClient } from "@lomi/db";

export interface NewReview {
  action: ReviewAction;
  correctedValue: string | null;
  correctedCurrency: string | null;
  note: string | null;
}

export class ValueRepository {
  constructor(private readonly prisma: PrismaClient) {}

  findFieldType(valueId: string) {
    return this.prisma.extractedValue.findUnique({
      where: { id: valueId },
      select: { fieldType: true },
    });
  }

  // Append-only: a re-review adds a row and the latest one is in force. Only the current version
  // of a document is reviewable, and only once it's extracted; older versions are history. The
  // document row is locked FOR SHARE, which conflicts with a new-version upload's FOR UPDATE, so
  // the "is it current?" check can't be overtaken by an upload before the review is written.
  async createReview(valueId: string, review: NewReview) {
    return this.prisma.$transaction(async (tx) => {
      const value = await tx.extractedValue.findUnique({
        where: { id: valueId },
        select: { versionId: true, version: { select: { documentId: true } } },
      });
      if (!value) return { outcome: "not_found" as const };
      const { versionId, version } = value;

      await tx.$queryRaw`SELECT id FROM documents WHERE id = ${version.documentId} FOR SHARE`;
      const current = await tx.documentVersion.findFirst({
        where: { documentId: version.documentId },
        orderBy: { versionNo: "desc" },
        select: { id: true, status: true },
      });
      if (current?.id !== versionId || current.status !== VersionStatus.Extracted) {
        return { outcome: "not_reviewable" as const };
      }

      const created = await tx.review.create({ data: { valueId, ...review } });
      return { outcome: "created" as const, review: created };
    });
  }
}
