import type { VersionStatus as CoreVersionStatus } from "@lomi/core";
import { type Prisma, PrismaClient, type VersionStatus as DbVersionStatus } from "@prisma/client";

export * from "@prisma/client";

// Repositories accept either, so a service can compose several of them in one transaction.
export type DbClient = PrismaClient | Prisma.TransactionClient;

export function createPrismaClient(): PrismaClient {
  return new PrismaClient();
}

// Fails the build if the Postgres enum and core's copy of VersionStatus drift apart.
type Equals<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Assert<T extends true> = T;
export type VersionStatusInSync = Assert<Equals<DbVersionStatus, CoreVersionStatus>>;
