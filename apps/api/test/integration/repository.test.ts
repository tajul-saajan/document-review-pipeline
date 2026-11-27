import type { PrismaClient } from "@lomi/db";
import { createTestPrisma, fixturePdf, resetDatabase } from "@lomi/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DocumentRepository } from "../../src/documents/repository.js";

let prisma: PrismaClient;
let repository: DocumentRepository;

beforeAll(() => {
  prisma = createTestPrisma();
  repository = new DocumentRepository(prisma);
});

afterAll(async () => {
  await prisma.$disconnect();
});

beforeEach(async () => {
  await resetDatabase(prisma);
});

describe("DocumentRepository.createWithFirstVersion", () => {
  it("creates the document and a queued version 1 holding the PDF", async () => {
    const pdf = fixturePdf();

    const version = await repository.createWithFirstVersion({
      id: "doc-1",
      type: "invoice",
      title: "Invoice",
      pdf,
    });

    expect(version).toEqual({ id: expect.any(String), versionNo: 1, status: "queued" });
    const stored = await prisma.documentVersion.findUniqueOrThrow({ where: { id: version.id } });
    expect(stored.documentId).toBe("doc-1");
    expect(Buffer.compare(Buffer.from(stored.pdf), Buffer.from(pdf))).toBe(0);
  });

  it("leaves no document behind when the version insert fails", async () => {
    // Fault injection: make Postgres reject the version row only, after the document row.
    await prisma.$executeRawUnsafe(
      `ALTER TABLE document_versions ADD CONSTRAINT test_reject_tiny_pdf CHECK (octet_length(pdf) > 10)`,
    );
    try {
      await expect(
        repository.createWithFirstVersion({
          id: "doc-1",
          type: "invoice",
          title: "Invoice",
          pdf: new Uint8Array([1, 2, 3]),
        }),
      ).rejects.toThrow(/test_reject_tiny_pdf/);

      expect(await prisma.document.count()).toBe(0);
      expect(await prisma.documentVersion.count()).toBe(0);
    } finally {
      await prisma.$executeRawUnsafe(
        `ALTER TABLE document_versions DROP CONSTRAINT test_reject_tiny_pdf`,
      );
    }
  });
});
