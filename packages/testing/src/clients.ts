import { createPrismaClient, type PrismaClient } from "@lomi/db";
import { Redis } from "ioredis";
import { inject } from "vitest";

// Prisma opens pool connections lazily, so a burst of concurrent queries on a fresh client (the
// concurrent-claims tests) opens many Postgres backends at once. Under a full monorepo run every
// suite starts its own containers in the same Docker VM, and opening one can exceed Prisma's
// default 5s connect_timeout ("Can't reach database server"). 20s stays below the 30s test
// timeout, so a database that is really down still fails with Prisma's own message.
export function createTestPrisma(): PrismaClient {
  const url = new URL(inject("databaseUrl"));
  url.searchParams.set("connect_timeout", "20");
  return createPrismaClient(url.toString());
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
