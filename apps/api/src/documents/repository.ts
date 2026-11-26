import type { DbClient, PrismaClient } from "@lomi/db";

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
}
