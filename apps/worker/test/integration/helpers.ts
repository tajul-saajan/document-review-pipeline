import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { PrismaClient, type VersionStatus } from "@lomi/db";
import { Redis } from "ioredis";
import { inject } from "vitest";

const fixturesDir = new URL("../../../../fixtures/documents/", import.meta.url);

export function fixturePdf(file = "invoice-001.pdf"): Uint8Array<ArrayBuffer> {
  return new Uint8Array(readFileSync(new URL(file, fixturesDir)));
}

export function createPrisma(): PrismaClient {
  return new PrismaClient({ datasourceUrl: inject("databaseUrl") });
}

// BullMQ requires maxRetriesPerRequest: null on connections a Worker blocks on.
export function createRedis(): Redis {
  return new Redis(inject("redisUrl"), { maxRetriesPerRequest: null });
}

export async function resetDatabase(prisma: PrismaClient): Promise<void> {
  await prisma.$executeRawUnsafe(
    'TRUNCATE "reviews", "extracted_values", "extraction_attempts", "document_versions", "documents" CASCADE',
  );
}

export interface VersionSeed {
  status?: VersionStatus;
  attempts?: number;
  leaseExpiresAt?: Date | null;
  claimToken?: string | null;
  parsedText?: string | null;
  pdfFile?: string;
}

// A version as the API would leave it after upload (queued), or in any later state for
// tests that start mid-flight.
export async function seedVersion(prisma: PrismaClient, seed: VersionSeed = {}): Promise<string> {
  const document = await prisma.document.create({
    data: { id: `doc-${randomUUID()}`, type: "invoice", title: "Test invoice" },
  });
  const { id } = await prisma.documentVersion.create({
    data: {
      documentId: document.id,
      versionNo: 1,
      pdf: fixturePdf(seed.pdfFile),
      status: seed.status,
      attempts: seed.attempts,
      leaseExpiresAt: seed.leaseExpiresAt,
      claimToken: seed.claimToken,
      parsedText: seed.parsedText,
    },
  });
  return id;
}

export function inThePast(): Date {
  return new Date(Date.now() - 60_000);
}

export function inTheFuture(): Date {
  return new Date(Date.now() + 60_000);
}

// Simulates the owning worker going silent (killed, paused) until its lease runs out.
export async function expireLease(prisma: PrismaClient, versionId: string): Promise<void> {
  await prisma.documentVersion.update({
    where: { id: versionId },
    data: { leaseExpiresAt: inThePast() },
  });
}

export function getVersion(prisma: PrismaClient, versionId: string) {
  return prisma.documentVersion.findUniqueOrThrow({ where: { id: versionId } });
}

export function getAttempts(prisma: PrismaClient, versionId: string) {
  return prisma.extractionAttempt.findMany({ where: { versionId } });
}

// A fake parser that blocks until the test decides how it ends: stands in for a slow
// parse/LLM call, or for a worker that is killed while one is in flight.
export function blockingParser() {
  let resolveStarted!: () => void;
  let resolveResult!: (text: string) => void;
  let rejectResult!: (err: Error) => void;
  const started = new Promise<void>((resolve) => (resolveStarted = resolve));
  const result = new Promise<string>((resolve, reject) => {
    resolveResult = resolve;
    rejectResult = reject;
  });
  return {
    parse: (_pdf: Uint8Array) => {
      resolveStarted();
      return result;
    },
    started,
    succeed: (text: string) => resolveResult(text),
    fail: (err: Error) => rejectResult(err),
  };
}

export async function waitFor(
  condition: () => Promise<boolean>,
  { timeoutMs = 15_000, intervalMs = 100 } = {},
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`condition not met within ${timeoutMs}ms`);
}
