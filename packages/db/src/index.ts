import type { VersionStatus as CoreVersionStatus } from "@lomi/core";
import { type Prisma, PrismaClient, type VersionStatus as DbVersionStatus } from "@prisma/client";

export * from "@prisma/client";

// Repositories accept either, so a service can compose several of them in one transaction.
export type DbClient = PrismaClient | Prisma.TransactionClient;

// Callers pass the URL they validated, so Prisma can't connect somewhere other than what the
// app's config check approved (e.g. a test passing its own env).
export function createPrismaClient(datasourceUrl?: string): PrismaClient {
  return new PrismaClient(datasourceUrl ? { datasourceUrl } : undefined);
}

// Fails the build if the Postgres enum and core's copy of VersionStatus drift apart.
type Equals<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Assert<T extends true> = T;
export type VersionStatusInSync = Assert<Equals<DbVersionStatus, CoreVersionStatus>>;
