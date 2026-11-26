import type { Prisma, PrismaClient } from "@lomi/db";

type Db = PrismaClient | Prisma.TransactionClient;

export class DocumentRepository {
  constructor(private readonly prisma: PrismaClient) {}

  findAllWithLatestVersion(db: Db = this.prisma) {
    return db.document.findMany({
      orderBy: { createdAt: "asc" },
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
