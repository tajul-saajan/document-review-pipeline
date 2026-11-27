import type { DocumentType } from "@lomi/core";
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
          select: { versionNo: true, status: true },
        },
      },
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
}
