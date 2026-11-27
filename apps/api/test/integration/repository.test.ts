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

describe("DocumentRepository.createNextVersion", () => {
  it("returns null and writes nothing for an unknown document", async () => {
    expect(await repository.createNextVersion("doc-missing", fixturePdf())).toBeNull();

    expect(await prisma.documentVersion.count()).toBe(0);
  });

  it("returns the document and the new queued version", async () => {
    await repository.createWithFirstVersion({
      id: "doc-1",
      type: "lease",
      title: "Lease",
      pdf: fixturePdf(),
    });

    const created = await repository.createNextVersion("doc-1", fixturePdf("invoice-001.v2.pdf"));

    expect(created).toEqual({
      document: { id: "doc-1", type: "lease", title: "Lease" },
      version: { id: expect.any(String), versionNo: 2, status: "queued" },
    });
  });

  it("rolls back the supersede when the new version cannot be inserted", async () => {
    await repository.createWithFirstVersion({
      id: "doc-1",
      type: "invoice",
      title: "Invoice",
      pdf: fixturePdf(),
    });
    // Fault injection: Postgres rejects the new version row after the supersede ran.
    await prisma.$executeRawUnsafe(
      `ALTER TABLE document_versions ADD CONSTRAINT test_reject_tiny_pdf CHECK (octet_length(pdf) > 10)`,
    );
    try {
      await expect(
        repository.createNextVersion("doc-1", new Uint8Array([1, 2, 3])),
      ).rejects.toThrow(/test_reject_tiny_pdf/);

      const versions = await prisma.documentVersion.findMany({ where: { documentId: "doc-1" } });
      expect(versions.map(({ versionNo, status }) => ({ versionNo, status }))).toEqual([
        { versionNo: 1, status: "queued" },
      ]);
    } finally {
      await prisma.$executeRawUnsafe(
        `ALTER TABLE document_versions DROP CONSTRAINT test_reject_tiny_pdf`,
      );
    }
  });
});
