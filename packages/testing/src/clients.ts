import { createPrismaClient, type PrismaClient } from "@lomi/db";
import { Redis } from "ioredis";
import { inject } from "vitest";

export function createTestPrisma(): PrismaClient {
  return createPrismaClient(inject("databaseUrl"));
}

export function createTestRedis(): Redis {
  const url = inject("redisUrl");
  if (!url) throw new Error("Redis not started: use createGlobalSetup({ redis: true })");
  // BullMQ requires maxRetriesPerRequest: null on connections a Worker blocks on.
  return new Redis(url, { maxRetriesPerRequest: null });
}

// Reads the table list from the database so a new table can't be missed when tests reset.
export async function resetDatabase(prisma: PrismaClient): Promise<void> {
  const tables = await prisma.$queryRaw<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables
    WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  if (tables.length === 0) return;
  const list = tables.map(({ tablename }) => `"${tablename}"`).join(", ");
  await prisma.$executeRawUnsafe(`TRUNCATE ${list} CASCADE`);
}
