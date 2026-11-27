import { randomUUID } from "node:crypto";
import type { PrismaClient, VersionStatus } from "@lomi/db";
import { fixturePdf } from "@lomi/testing";
import type { Extractor } from "../../src/extraction/llm.js";

// Stand-in for the LLM where a test is about claims, leases or recovery rather than values:
// returns no fields, so every expected field becomes a not_returned gap.
export const noFieldsExtractor: Extractor = {
  extract: async () => ({
    model: "fake-model",
    prompt: "fake prompt",
    rawResponse: {},
    output: { fields: [] },
  }),
};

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
