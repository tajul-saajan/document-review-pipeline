import type { DocumentSummaryDto } from "@lomi/contracts";
import type { PrismaClient, VersionStatus } from "@lomi/db";
import { createTestPrisma, resetDatabase } from "@lomi/testing";
import type { Express } from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp, minutesAfter, seedDocument } from "./helpers.js";

let prisma: PrismaClient;
let app: Express;

beforeAll(() => {
  prisma = createTestPrisma();
  app = buildApp(prisma);
});

afterAll(async () => {
  await prisma.$disconnect();
});

beforeEach(async () => {
  await resetDatabase(prisma);
});

async function listDocuments(): Promise<{ status: number; body: DocumentSummaryDto[] }> {
  const res = await request(app).get("/documents");
  return { status: res.status, body: res.body };
}

describe("GET /health", () => {
  it("returns 200 with status UP", async () => {
    const res = await request(app).get("/health");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "UP" });
  });
});

describe("GET /documents", () => {
  it("returns an empty list when there are no documents", async () => {
    const { status, body } = await listDocuments();

    expect(status).toBe(200);
    expect(body).toEqual([]);
  });

  it("reports the latest version and its status, not an earlier version's", async () => {
    const id = await seedDocument(prisma, {
      versions: [
        { versionNo: 1, status: "extracted" },
        { versionNo: 2, status: "extracted" },
        { versionNo: 3, status: "queued" },
      ],
    });

    const { status, body } = await listDocuments();

    expect(status).toBe(200);
    expect(body).toHaveLength(1);
    expect(body[0]).toMatchObject({ id, currentVersion: 3, status: "queued" });
  });

  it("takes the highest version number as current, not the last inserted", async () => {
    await seedDocument(prisma, {
      versions: [
        { versionNo: 2, status: "extracted" },
        { versionNo: 10, status: "failed" },
        { versionNo: 9, status: "extracting" },
      ],
    });

    const { body } = await listDocuments();

    // 10 also sorts before 9 as a string, so this pins numeric ordering too.
    expect(body[0]).toMatchObject({ currentVersion: 10, status: "failed" });
  });

  it.each<VersionStatus>(["queued", "extracting", "extracted", "failed"])(
    "passes status %s through unchanged",
    async (versionStatus) => {
      await seedDocument(prisma, { versions: [{ versionNo: 1, status: versionStatus }] });

      const { body } = await listDocuments();

      expect(body[0]?.status).toBe(versionStatus);
    },
  );

  it("skips a document with no versions and one with an unknown type, still returning the rest", async () => {
    const base = new Date("2026-01-01T00:00:00Z");
    const first = await seedDocument(prisma, { type: "invoice", createdAt: base });
    await seedDocument(prisma, { type: "lease", createdAt: minutesAfter(base, 1), versions: [] });
    await seedDocument(prisma, { type: "purchase_order", createdAt: minutesAfter(base, 2) });
    const last = await seedDocument(prisma, {
      type: "market_report",
      createdAt: minutesAfter(base, 3),
    });

    const { status, body } = await listDocuments();

    expect(status).toBe(200);
    expect(body.map((d) => d.id)).toEqual([first, last]);
  });

  it("orders documents by creation time, oldest first", async () => {
    // Insertion order (a, c, b) and id order (a, b, c) both disagree with createdAt order (c, b, a).
    const base = new Date("2026-01-01T00:00:00Z");
    await seedDocument(prisma, { id: "doc-a", createdAt: minutesAfter(base, 2) });
    await seedDocument(prisma, { id: "doc-c", createdAt: base });
    await seedDocument(prisma, { id: "doc-b", createdAt: minutesAfter(base, 1) });

    const { body } = await listDocuments();

    expect(body.map((d) => d.id)).toEqual(["doc-c", "doc-b", "doc-a"]);
  });

  it("orders documents created at the same moment by id, so the list order is stable", async () => {
    // Inserted out of id order, so returning rows in storage order would fail.
    const sameMoment = new Date("2026-01-01T00:00:00Z");
    await seedDocument(prisma, { id: "doc-b", createdAt: sameMoment });
    await seedDocument(prisma, { id: "doc-c", createdAt: sameMoment });
    await seedDocument(prisma, { id: "doc-a", createdAt: sameMoment });

    const { body } = await listDocuments();

    expect(body.map((d) => d.id)).toEqual(["doc-a", "doc-b", "doc-c"]);
  });

  it("returns exactly the summary fields, with no PDF bytes or internal columns", async () => {
    await seedDocument(prisma, {
      id: "invoice-001",
      type: "invoice",
      title: "Meridian invoice",
      versions: [
        { versionNo: 1, status: "extracted" },
        { versionNo: 2, status: "extracting" },
      ],
    });

    const { body } = await listDocuments();

    expect(body).toStrictEqual([
      {
        id: "invoice-001",
        type: "invoice",
        title: "Meridian invoice",
        currentVersion: 2,
        status: "extracting",
        progress: { pending: 0, approved: 0, corrected: 0, carriedOver: 0, total: 0 },
      },
    ]);
  });
});
