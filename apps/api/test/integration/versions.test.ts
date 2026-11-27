import { randomUUID } from "node:crypto";
import { EXTRACTION_QUEUE, type ExtractionJob } from "@lomi/contracts";
import type { PrismaClient, VersionStatus } from "@lomi/db";
import { createTestPrisma, createTestRedis, fixturePdf, resetDatabase } from "@lomi/testing";
import { Queue } from "bullmq";
import type { Express } from "express";
import { Redis } from "ioredis";
import request from "supertest";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  inject,
  it,
  vi,
} from "vitest";
import { ExtractionQueue } from "../../src/queue.js";
import { closedPort } from "../redis-endpoints.js";
import { buildApp, seedDocument } from "./helpers.js";

// POST /documents/:id/versions against real Postgres and Redis, wired as in src/main.ts.
// Brief: a new version of an existing document is uploaded; "nothing from the old version is
// deleted"; "a new version can arrive while the previous one is still extracting" (decided:
// supersede, docs/decisions.md); upload must feel instant and never wait for the LLM.

const V2 = "invoice-001.v2.pdf";

let prisma: PrismaClient;
let producerRedis: Redis;
let extractionQueue: ExtractionQueue;
let inspectRedis: Redis;
let jobs: Queue<ExtractionJob>;
let app: Express;

// Same client options as src/main.ts.
function producerClient(url: string): Redis {
  const redis = new Redis(url, { enableOfflineQueue: false, maxRetriesPerRequest: 1 });
  redis.on("error", () => {});
  return redis;
}

beforeAll(() => {
  prisma = createTestPrisma();
  producerRedis = producerClient(inject("redisUrl")!);
  extractionQueue = new ExtractionQueue(producerRedis);
  inspectRedis = createTestRedis();
  jobs = new Queue<ExtractionJob>(EXTRACTION_QUEUE, { connection: inspectRedis });
  app = buildApp(prisma, { queue: extractionQueue });
});

afterAll(async () => {
  await Promise.all([extractionQueue.close(), jobs.close()]);
  await Promise.all([producerRedis.quit(), inspectRedis.quit()]);
  await prisma.$disconnect();
});

beforeEach(async () => {
  await resetDatabase(prisma);
  await inspectRedis.flushall();
});

interface VersionUpload {
  file?: Buffer | null;
  filename?: string;
  contentType?: string;
}

function uploadVersion(target: Express, documentId: string, options: VersionUpload = {}) {
  const {
    file = Buffer.from(fixturePdf(V2)),
    filename = V2,
    contentType = "application/pdf",
  } = options;
  const req = request(target).post(`/documents/${documentId}/versions`);
  return file === null
    ? req.field("note", "no file")
    : req.attach("file", file, { filename, contentType });
}

function versionsOf(documentId: string) {
  return prisma.documentVersion.findMany({ where: { documentId }, orderBy: { versionNo: "asc" } });
}

async function versionRow(documentId: string, versionNo: number) {
  return prisma.documentVersion.findUniqueOrThrow({
    where: { documentId_versionNo: { documentId, versionNo } },
  });
}

// An earlier version the worker has finished with, holding one value and its review, as
// the brief says must remain queryable.
async function seedReviewedValue(versionId: string) {
  const value = await prisma.extractedValue.create({
    data: {
      versionId,
      field: "invoice_number",
      fieldType: "string",
      value: "INV-2025-0847",
      sourceText: "INV-2025-0847",
      evidence: "Invoice Number: INV-2025-0847",
    },
  });
  const review = await prisma.review.create({ data: { valueId: value.id, action: "approve" } });
  return { value, review };
}

async function invoiceWith(statuses: VersionStatus[]): Promise<string> {
  return seedDocument(prisma, {
    title: "Meridian invoice",
    versions: statuses.map((status, i) => ({ versionNo: i + 1, status })),
  });
}

describe("POST /documents/:id/versions — accepted", () => {
  it("returns 201 with a Location header and the summary at the next version, queued", async () => {
    const documentId = await invoiceWith(["extracted"]);

    const res = await uploadVersion(app, documentId);

    expect(res.status).toBe(201);
    expect(res.headers.location).toBe(`/documents/${documentId}`);
    expect(res.body).toStrictEqual({
      id: documentId,
      type: "invoice",
      title: "Meridian invoice",
      currentVersion: 2,
      status: "queued",
      // Counts are for the new version, which has no values yet.
      progress: { pending: 0, approved: 0, corrected: 0, carriedOver: 0, total: 0 },
    });
  });

  it("stores version 2 queued with the exact uploaded bytes, leaving the document's type and title alone", async () => {
    const documentId = await invoiceWith(["extracted"]);

    await uploadVersion(app, documentId);

    const v2 = await versionRow(documentId, 2);
    expect(v2.status).toBe("queued");
    expect(Buffer.compare(Buffer.from(v2.pdf), Buffer.from(fixturePdf(V2)))).toBe(0);
    expect(await prisma.document.findUniqueOrThrow({ where: { id: documentId } })).toMatchObject({
      type: "invoice",
      title: "Meridian invoice",
    });
  });

  it("puts one extraction job on the queue whose id is the new version's id", async () => {
    const documentId = await invoiceWith(["extracted"]);

    await uploadVersion(app, documentId);

    const v2 = await versionRow(documentId, 2);
    const job = await jobs.getJob(v2.id);
    expect(job?.data).toEqual({ versionId: v2.id });
    expect(await jobs.count()).toBe(1);
  });

  it("numbers the new version one past the highest existing version, not the count", async () => {
    // Gaps can't arise through the API, but the number must come from the max, not a count.
    const documentId = await seedDocument(prisma, {
      versions: [
        { versionNo: 1, status: "extracted" },
        { versionNo: 3, status: "failed" },
      ],
    });

    const res = await uploadVersion(app, documentId);

    expect(res.body.currentVersion).toBe(4);
  });

  it("reports the new version as current in GET /documents", async () => {
    const documentId = await invoiceWith(["extracted"]);
    const created = await uploadVersion(app, documentId);

    const list = await request(app).get("/documents");

    expect(list.body).toStrictEqual([created.body]);
  });

  it("accepts a real PDF sent with a generic MIME type", async () => {
    const documentId = await invoiceWith(["extracted"]);

    const res = await uploadVersion(app, documentId, {
      contentType: "application/octet-stream",
      filename: "upload",
    });

    expect(res.status).toBe(201);
  });
});

describe("POST /documents/:id/versions — rejected, nothing stored or queued", () => {
  async function expectOnlyVersion1(documentId: string) {
    const versions = await versionsOf(documentId);
    expect(versions.map(({ versionNo, status }) => ({ versionNo, status }))).toEqual([
      { versionNo: 1, status: "queued" },
    ]);
    expect(await jobs.count()).toBe(0);
  }

  it("returns 404 NOT_FOUND for an unknown document and creates nothing", async () => {
    const res = await uploadVersion(app, "doc-does-not-exist");

    expect(res.status).toBe(404);
    expect(res.body.error).toMatchObject({ code: "NOT_FOUND", message: expect.any(String) });
    expect(await prisma.document.count()).toBe(0);
    expect(await prisma.documentVersion.count()).toBe(0);
    expect(await jobs.count()).toBe(0);
  });

  it("returns 422 naming the file field when no file is sent", async () => {
    const documentId = await invoiceWith(["queued"]);

    const res = await uploadVersion(app, documentId, { file: null });

    expect(res.status).toBe(422);
    expect(res.body.error).toMatchObject({ code: "VALIDATION_FAILED" });
    expect(res.body.error.details).toContainEqual({ field: "file", message: expect.any(String) });
    await expectOnlyVersion1(documentId);
  });

  it("returns 415 for non-PDF bytes even when the client claims application/pdf", async () => {
    const documentId = await invoiceWith(["queued"]);

    const res = await uploadVersion(app, documentId, {
      file: Buffer.from("PK\u0003\u0004 definitely a zip, not a pdf"),
      filename: "invoice.pdf",
      contentType: "application/pdf",
    });

    expect(res.status).toBe(415);
    expect(res.body.error).toMatchObject({ code: "UNSUPPORTED_MEDIA_TYPE" });
    await expectOnlyVersion1(documentId);
  });

  it("returns 413 when the file exceeds the upload size limit", async () => {
    const small = buildApp(prisma, { queue: extractionQueue, maxUploadBytes: 1024 });
    const documentId = await invoiceWith(["queued"]);

    // The v2 invoice fixture is well over 1 KiB.
    const res = await uploadVersion(small, documentId);

    expect(res.status).toBe(413);
    expect(res.body.error).toMatchObject({ code: "FILE_TOO_LARGE" });
    await expectOnlyVersion1(documentId);
  });

  it("does not supersede the in-progress version when the upload is rejected", async () => {
    // A rejected request must not have side effects: the previous version keeps extracting.
    const documentId = await invoiceWith(["queued"]);

    await uploadVersion(app, documentId, { file: Buffer.from("not a pdf") });

    expect((await versionRow(documentId, 1)).status).toBe("queued");
  });
});

describe("POST /documents/:id/versions — earlier versions (supersede)", () => {
  it("supersedes a previous version that is still queued", async () => {
    const documentId = await invoiceWith(["queued"]);

    await uploadVersion(app, documentId);

    expect((await versionRow(documentId, 1)).status).toBe("superseded");
    expect((await versionRow(documentId, 2)).status).toBe("queued");
  });

  it("supersedes a previous version mid-extraction and clears its claim token and lease", async () => {
    const documentId = await invoiceWith(["queued"]);
    // A worker holds the claim: as ExtractionRepository.claim leaves the row.
    await prisma.documentVersion.update({
      where: { documentId_versionNo: { documentId, versionNo: 1 } },
      data: {
        status: "extracting",
        claimToken: randomUUID(),
        leaseExpiresAt: new Date(Date.now() + 60_000),
        attempts: 1,
      },
    });

    const res = await uploadVersion(app, documentId);

    expect(res.status).toBe(201);
    expect(await versionRow(documentId, 1)).toMatchObject({
      status: "superseded",
      claimToken: null,
      leaseExpiresAt: null,
    });
  });

  it("keeps a superseded version in history rather than deleting it", async () => {
    const documentId = await invoiceWith(["queued"]);
    const before = await versionRow(documentId, 1);

    await uploadVersion(app, documentId);

    const after = await versionRow(documentId, 1);
    expect(after.id).toBe(before.id);
    expect(Buffer.compare(Buffer.from(after.pdf), Buffer.from(before.pdf))).toBe(0);
  });

  it.each<VersionStatus>(["extracted", "failed"])(
    "leaves an earlier %s version, its values and reviews untouched",
    async (status) => {
      const documentId = await invoiceWith([status]);
      const v1Before = await versionRow(documentId, 1);
      const { value, review } = await seedReviewedValue(v1Before.id);

      await uploadVersion(app, documentId);

      const v1After = await versionRow(documentId, 1);
      expect(v1After).toStrictEqual(v1Before);
      expect(await prisma.extractedValue.findMany({ where: { versionId: v1Before.id } })).toEqual([
        value,
      ]);
      expect(await prisma.review.findMany({ where: { valueId: value.id } })).toEqual([review]);
    },
  );

  it("supersedes only the in-progress version when the history mixes states", async () => {
    // v1 extracted and reviewed, v2 failed, v3 still extracting: only v3 is replaced.
    const documentId = await invoiceWith(["extracted", "failed", "extracting"]);

    await uploadVersion(app, documentId);

    const statuses = (await versionsOf(documentId)).map(({ versionNo, status }) => [
      versionNo,
      status,
    ]);
    expect(statuses).toEqual([
      [1, "extracted"],
      [2, "failed"],
      [3, "superseded"],
      [4, "queued"],
    ]);
  });

  it("does not touch versions of other documents", async () => {
    const documentId = await invoiceWith(["queued"]);
    const otherId = await invoiceWith(["extracting"]);

    await uploadVersion(app, documentId);

    expect((await versionsOf(otherId)).map(({ status }) => status)).toEqual(["extracting"]);
  });
});

describe("POST /documents/:id/versions — concurrent uploads for one document", () => {
  it("accepts all of them with consecutive version numbers, leaving only the newest active", async () => {
    const documentId = await invoiceWith(["extracting"]);
    const parallel = 5;

    const responses = await Promise.all(
      Array.from({ length: parallel }, () => uploadVersion(app, documentId)),
    );

    expect(responses.map(({ status }) => status)).toEqual(Array(parallel).fill(201));
    expect(responses.map(({ body }) => body.currentVersion).sort((a, b) => a - b)).toEqual([
      2, 3, 4, 5, 6,
    ]);

    const versions = await versionsOf(documentId);
    expect(versions.map(({ versionNo }) => versionNo)).toEqual([1, 2, 3, 4, 5, 6]);
    const active = versions.filter(({ status }) => status !== "superseded");
    expect(active.map(({ versionNo, status }) => ({ versionNo, status }))).toEqual([
      { versionNo: 6, status: "queued" },
    ]);
  });

  it("enqueues every new version, so the newest is never left waiting for the reconciler", async () => {
    const documentId = await invoiceWith(["queued"]);

    await Promise.all(Array.from({ length: 3 }, () => uploadVersion(app, documentId)));

    const newest = await versionRow(documentId, 4);
    expect(await jobs.getJob(newest.id)).toBeDefined();
  });
});

describe("POST /documents/:id/versions — Redis unavailable", () => {
  beforeEach(() => {
    // The queue's error listener and enqueue warnings are expected noise here.
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns 201 promptly with the new version queued and the previous one superseded", async () => {
    const downRedis = producerClient(`redis://127.0.0.1:${await closedPort()}`);
    const offline = buildApp(prisma, { queue: new ExtractionQueue(downRedis) });
    const documentId = await invoiceWith(["extracting"]);

    try {
      const start = performance.now();
      const res = await uploadVersion(offline, documentId);
      const elapsedMs = performance.now() - start;

      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ currentVersion: 2, status: "queued" });
      // Brief: "Uploading must feel instant"; Postgres holds the version for the reconciler.
      expect(elapsedMs, "upload with Redis down should return well under a second").toBeLessThan(
        1_000,
      );
      expect((await versionRow(documentId, 2)).status).toBe("queued");
      expect((await versionRow(documentId, 1)).status).toBe("superseded");
    } finally {
      downRedis.disconnect();
    }
  });
});
