import { EXTRACTION_QUEUE, type ExtractionJob } from "@lomi/contracts";
import type { PrismaClient } from "@lomi/db";
import {
  createTestPrisma,
  createTestRedis,
  fixturePdf,
  resetDatabase,
  waitFor,
} from "@lomi/testing";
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
import { closedPort, switchableProxy } from "../redis-endpoints.js";
import { buildApp } from "./helpers.js";

// POST /documents against real Postgres and Redis, with the real ExtractionQueue wired as in
// src/main.ts. Brief: upload responds right away and never waits for extraction; Postgres is
// the system of record, Redis only carries the job.

const INVOICE = "invoice-001.pdf";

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

interface UploadOptions {
  file?: Buffer | null;
  filename?: string;
  contentType?: string;
  fileField?: string;
  type?: string | null;
  title?: string;
  extraFields?: Record<string, string>;
}

function upload(target: Express, options: UploadOptions = {}) {
  const {
    file = Buffer.from(fixturePdf(INVOICE)),
    filename = INVOICE,
    contentType = "application/pdf",
    fileField = "file",
    type = "invoice",
    title,
    extraFields = {},
  } = options;
  let req = request(target).post("/documents");
  if (type !== null) req = req.field("type", type);
  if (title !== undefined) req = req.field("title", title);
  for (const [name, value] of Object.entries(extraFields)) req = req.field(name, value);
  if (file !== null) req = req.attach(fileField, file, { filename, contentType });
  return req;
}

async function storedVersions() {
  return prisma.documentVersion.findMany({ include: { document: true } });
}

async function jobCount(): Promise<number> {
  return jobs.count();
}

async function expectNothingStoredOrQueued(): Promise<void> {
  expect(await prisma.document.count()).toBe(0);
  expect(await prisma.documentVersion.count()).toBe(0);
  expect(await jobCount()).toBe(0);
}

describe("POST /documents — accepted upload", () => {
  it("returns 201 with a Location header and the document summary", async () => {
    const res = await upload(app, { title: "Meridian invoice" });

    expect(res.status).toBe(201);
    expect(res.body).toStrictEqual({
      id: expect.stringMatching(
        /^doc-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
      ),
      type: "invoice",
      title: "Meridian invoice",
      currentVersion: 1,
      status: "queued",
      // The new version has no values yet.
      progress: { pending: 0, approved: 0, corrected: 0, carriedOver: 0, total: 0 },
    });
    expect(res.headers.location).toBe(`/documents/${res.body.id}`);
  });

  it("stores the document with version 1 queued and the exact PDF bytes", async () => {
    const res = await upload(app, { title: "Meridian invoice" });

    const versions = await storedVersions();
    expect(versions).toHaveLength(1);
    const [version] = versions;
    expect(version).toMatchObject({
      documentId: res.body.id,
      versionNo: 1,
      status: "queued",
      document: { id: res.body.id, type: "invoice", title: "Meridian invoice" },
    });
    expect(Buffer.compare(Buffer.from(version!.pdf), Buffer.from(fixturePdf(INVOICE)))).toBe(0);
  });

  it("puts one extraction job on the queue whose id is the new version's id", async () => {
    await upload(app);

    const [version] = await storedVersions();
    const job = await jobs.getJob(version!.id);
    expect(job?.data).toEqual({ versionId: version!.id });
    expect(await jobCount()).toBe(1);
  });

  it.each([
    ["invoice", "invoice-001.pdf"],
    ["lease", "lease-excerpt-001.pdf"],
    ["market_report", "market-report-excerpt-001.pdf"],
  ])("accepts type %s", async (type, file) => {
    const res = await upload(app, { type, file: Buffer.from(fixturePdf(file)), filename: file });

    expect(res.status).toBe(201);
    expect(res.body.type).toBe(type);
  });

  it("defaults the title to the file name without its .pdf extension", async () => {
    const res = await upload(app, {
      file: Buffer.from(fixturePdf("invoice-001.v2.pdf")),
      filename: "invoice-001.v2.pdf",
    });

    // Only the trailing extension goes; the dot inside the name stays.
    expect(res.body.title).toBe("invoice-001.v2");
    const [version] = await storedVersions();
    expect(version!.document.title).toBe("invoice-001.v2");
  });

  it("uses the explicit title instead of the file name when one is given", async () => {
    const res = await upload(app, { title: "Meridian — revised", filename: "scan-0042.pdf" });

    expect(res.body.title).toBe("Meridian — revised");
    const [version] = await storedVersions();
    expect(version!.document.title).toBe("Meridian — revised");
  });

  it("generates the id on the server and ignores one supplied by the client", async () => {
    const res = await upload(app, { extraFields: { id: "doc-chosen-by-client" } });

    expect(res.status).toBe(201);
    expect(res.body.id).not.toBe("doc-chosen-by-client");
    expect(await prisma.document.findUnique({ where: { id: "doc-chosen-by-client" } })).toBeNull();
  });

  it("creates a separate document each time the same file is uploaded", async () => {
    const first = await upload(app);
    const second = await upload(app);

    expect(first.body.id).not.toBe(second.body.id);
    expect(await prisma.document.count()).toBe(2);
    expect(await jobCount()).toBe(2);
  });

  it("judges a PDF by its bytes, so a real PDF sent with a generic MIME type is accepted", async () => {
    const res = await upload(app, { contentType: "application/octet-stream", filename: "upload" });

    expect(res.status).toBe(201);
  });

  it("lists the uploaded document in GET /documents", async () => {
    const created = await upload(app, { title: "Meridian invoice" });

    const list = await request(app).get("/documents");

    expect(list.body).toStrictEqual([created.body]);
  });
});

describe("POST /documents — rejected upload", () => {
  it.each<[string, UploadOptions, string]>([
    ["the file is missing", { file: null }, "file"],
    ["the type is missing", { type: null }, "type"],
    ["the type is unknown", { type: "purchase_order" }, "type"],
    ["the title is empty", { title: "" }, "title"],
    ["the title is only whitespace", { title: "   " }, "title"],
  ])("returns 422 naming the field when %s, storing nothing", async (_case, options, field) => {
    const res = await upload(app, options);

    expect(res.status).toBe(422);
    expect(res.body.error).toMatchObject({
      code: "VALIDATION_FAILED",
      message: expect.any(String),
    });
    expect(res.body.error.details).toContainEqual({ field, message: expect.any(String) });
    await expectNothingStoredOrQueued();
  });

  it("reports every invalid field at once", async () => {
    const res = await upload(app, { file: null, type: null });

    expect(res.status).toBe(422);
    const fields = res.body.error.details.map((d: { field: string }) => d.field);
    expect(fields).toEqual(expect.arrayContaining(["file", "type"]));
  });

  it("returns 415 for non-PDF bytes even when the client claims application/pdf", async () => {
    const res = await upload(app, {
      file: Buffer.from("PK\u0003\u0004 definitely a zip, not a pdf"),
      filename: "invoice.pdf",
      contentType: "application/pdf",
    });

    expect(res.status).toBe(415);
    expect(res.body.error).toMatchObject({ code: "UNSUPPORTED_MEDIA_TYPE" });
    await expectNothingStoredOrQueued();
  });

  it("returns 413 when the file exceeds the upload size limit, storing nothing", async () => {
    const small = buildApp(prisma, { queue: extractionQueue, maxUploadBytes: 1024 });

    // The invoice fixture is 1,624 bytes.
    const res = await upload(small);

    expect(res.status).toBe(413);
    expect(res.body.error).toMatchObject({ code: "FILE_TOO_LARGE" });
    await expectNothingStoredOrQueued();
  });

  it("accepts a file exactly at the upload size limit", async () => {
    const small = buildApp(prisma, { queue: extractionQueue, maxUploadBytes: 1024 });
    const exactlyAtLimit = Buffer.concat([Buffer.from("%PDF-"), Buffer.alloc(1024 - 5, 0x20)]);

    const res = await upload(small, { file: exactlyAtLimit });

    expect(res.status).toBe(201);
  });

  it("returns 400 when the file arrives under an unexpected field name, storing nothing", async () => {
    const res = await upload(app, { fileField: "document" });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({ code: expect.any(String), message: expect.any(String) });
    await expectNothingStoredOrQueued();
  });
});

describe("POST /documents — Redis unavailable", () => {
  beforeEach(() => {
    // The queue's error listener and enqueue warnings are expected noise here.
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function timedUpload(target: Express) {
    const start = performance.now();
    const res = await upload(target);
    return { res, elapsedMs: performance.now() - start };
  }

  it("returns 201 promptly with version 1 queued when Redis has been down since the API started", async () => {
    const downRedis = producerClient(`redis://127.0.0.1:${await closedPort()}`);
    const offline = buildApp(prisma, { queue: new ExtractionQueue(downRedis) });

    try {
      const { res, elapsedMs } = await timedUpload(offline);

      expect(res.status).toBe(201);
      const [version] = await storedVersions();
      expect(version).toMatchObject({ documentId: res.body.id, versionNo: 1, status: "queued" });
      // Brief: "Uploading must feel instant"; a Redis outage must not slow every upload.
      expect(elapsedMs, "upload with Redis down should return well under a second").toBeLessThan(
        1_000,
      );
    } finally {
      downRedis.disconnect();
    }
  });

  it("stays fast during an outage after startup and enqueues again once Redis is back", async () => {
    const proxy = await switchableProxy(inject("redisUrl")!);
    const redis = producerClient(proxy.url);
    const queue = new ExtractionQueue(redis);
    const target = buildApp(prisma, { queue });

    try {
      await upload(target);
      expect(await jobCount()).toBe(1);

      proxy.cut();
      const during = await timedUpload(target);
      expect(during.res.status).toBe(201);
      expect(during.elapsedMs).toBeLessThan(1_000);
      expect(await jobCount()).toBe(1);

      proxy.restore();
      await waitFor(async () => redis.status === "ready", { timeoutMs: 5_000 });
      const after = await upload(target);
      const version = await prisma.documentVersion.findFirstOrThrow({
        where: { documentId: after.body.id },
      });
      expect(await jobs.getJob(version.id)).toBeDefined();
      // The outage upload stays queued in Postgres for the reconciler, not lost.
      expect(
        await prisma.documentVersion.count({
          where: { documentId: during.res.body.id, status: "queued" },
        }),
      ).toBe(1);
    } finally {
      await queue.close().catch(() => {});
      redis.disconnect();
      await proxy.close();
    }
  });
});
