import { randomUUID } from "node:crypto";
import type { PrismaClient, VersionStatus } from "@lomi/db";
import { fixturePdf } from "@lomi/testing";
import type { Express } from "express";
import { createApp } from "../../src/app.js";
import { DocumentController } from "../../src/documents/controller.js";
import { DocumentRepository } from "../../src/documents/repository.js";
import { DocumentService } from "../../src/documents/service.js";
import type { JobQueue } from "../../src/queue.js";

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
  return createApp({ documents });
}

export interface DocumentSeed {
  id?: string;
  // Plain string so tests can store a type outside the known set (corrupt data).
  type?: string;
  title?: string;
  createdAt?: Date;
  // Inserted in the order given, so tests control insertion order independently of versionNo.
  versions?: { versionNo: number; status?: VersionStatus }[];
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
        pdf: fixturePdf(),
      },
    });
  }
  return document.id;
}

export function minutesAfter(base: Date, minutes: number): Date {
  return new Date(base.getTime() + minutes * 60_000);
}
