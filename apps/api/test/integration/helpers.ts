import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { PrismaClient, VersionStatus } from "@lomi/db";
import { fixturePdf } from "@lomi/testing";
import type { Express } from "express";
import { createApp } from "../../src/app.js";
import { DocumentController } from "../../src/documents/controller.js";
import { DocumentRepository } from "../../src/documents/repository.js";
import { DocumentService } from "../../src/documents/service.js";
import type { JobQueue } from "../../src/queue.js";
import { ValueController } from "../../src/values/controller.js";
import { ValueRepository } from "../../src/values/repository.js";
import { ValueService } from "../../src/values/service.js";

export const noopQueue: JobQueue = { enqueue: async () => true };

// Same wiring as src/main.ts, against the test database.
export function buildApp(
  prisma: PrismaClient,
  { queue = noopQueue, maxUploadBytes = 10 * 1024 * 1024 } = {},
): Express {
  const documents = new DocumentController(
    new DocumentService(new DocumentRepository(prisma), queue),
    { maxUploadBytes },
  );
  const values = new ValueController(new ValueService(new ValueRepository(prisma)));
  return createApp({ documents, values });
}

export interface DocumentSeed {
  id?: string;
  // Plain string so tests can store a type outside the known set (corrupt data).
  type?: string;
  title?: string;
  createdAt?: Date;
  // Inserted in the order given, so tests control insertion order independently of versionNo.
  versions?: VersionSeed[];
}

export interface VersionSeed {
  versionNo: number;
  status?: VersionStatus;
  parsedText?: string;
  lastError?: string;
  createdAt?: Date;
}

export async function seedDocument(prisma: PrismaClient, seed: DocumentSeed = {}): Promise<string> {
  const document = await prisma.document.create({
    data: {
      id: seed.id ?? `doc-${randomUUID()}`,
      type: seed.type ?? "invoice",
      title: seed.title ?? "Test invoice",
      createdAt: seed.createdAt,
    },
  });
  for (const version of seed.versions ?? [{ versionNo: 1 }]) {
    await prisma.documentVersion.create({
      data: {
        documentId: document.id,
        versionNo: version.versionNo,
        status: version.status,
        parsedText: version.parsedText,
        lastError: version.lastError,
        createdAt: version.createdAt,
        pdf: fixturePdf(),
      },
    });
  }
  return document.id;
}

// Real unpdf output of fixtures/documents/*.pdf, kept with core's tests (see its fixtures/README.md).
export function parsedFixture(
  name: "invoice-001" | "invoice-001.v2" | "lease-excerpt-001" | "market-report-excerpt-001",
): string {
  const dir = path.resolve(import.meta.dirname, "../../../../packages/core/test/fixtures");
  return readFileSync(path.join(dir, `${name}.txt`), "utf8");
}

export function minutesAfter(base: Date, minutes: number): Date {
  return new Date(base.getTime() + minutes * 60_000);
}
