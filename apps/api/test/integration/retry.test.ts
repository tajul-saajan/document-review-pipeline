import { randomUUID } from "node:crypto";
import { EXTRACTION_QUEUE, type ExtractionJob } from "@lomi/contracts";
import type { PrismaClient, VersionStatus } from "@lomi/db";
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
import { closedPort } from "../redis-endpoints.js";
import { buildApp, parsedFixture, seedDocument } from "./helpers.js";

// POST /documents/:id/retry against real Postgres and Redis, wired as in src/main.ts.
// Brief: "A failure is a state, not an exception. An LLM or parsing error leaves the document
// visibly failed and retryable"; "Extracting the same document version twice must not duplicate
// values — however the second run happens (a retry, … an impatient user)"; Redis coordinates
// work, Postgres holds everything that must survive. Decided (docs/decisions.md, "Retry"): only
// the current version, only when failed → 202 + summary; otherwise 409 NOT_RETRYABLE; unknown
// document 404; same per-document row lock as new versions; past attempt rows kept.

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

function retry(target: Express, documentId: string) {
  return request(target).post(`/documents/${documentId}/retry`);
}

function uploadVersion(documentId: string) {
  return request(app)
    .post(`/documents/${documentId}/versions`)
    .attach("file", Buffer.from(fixturePdf("invoice-001.v2.pdf")), {
      filename: "invoice-001.v2.pdf",
      contentType: "application/pdf",
    });
}

function versionRow(documentId: string, versionNo: number) {
  return prisma.documentVersion.findUniqueOrThrow({
    where: { documentId_versionNo: { documentId, versionNo } },
  });
}

async function statusesOf(documentId: string) {
  const versions = await prisma.documentVersion.findMany({
    where: { documentId },
    orderBy: { versionNo: "asc" },
  });
  return versions.map(({ versionNo, status }) => [versionNo, status]);
}

// A version as the worker leaves it after failed attempts: parsed text kept, an error recorded,
// attempt rows as history. Claim token and lease are set too so the test proves retry clears them.
async function failedInvoice({ earlier = [] as VersionStatus[] } = {}) {
  const versionNo = earlier.length + 1;
  const documentId = await seedDocument(prisma, {
    title: "Meridian invoice",
    versions: [
      ...earlier.map((status, i) => ({ versionNo: i + 1, status })),
      {
        versionNo,
        status: "failed",
        parsedText: parsedFixture("invoice-001"),
        lastError: "LLM response was not valid JSON",
      },
    ],
  });
  const version = await prisma.documentVersion.update({
    where: { documentId_versionNo: { documentId, versionNo } },
    data: {
      attempts: 2,
      claimToken: randomUUID(),
      leaseExpiresAt: new Date(Date.now() + 60_000),
    },
  });
  for (const error of ["LLM request timed out", "LLM response was not valid JSON"]) {
    await prisma.extractionAttempt.create({
      data: {
        versionId: version.id,
        outcome: "failed",
        model: "claude-opus-5-5",
        prompt: "Extract the invoice fields…",
        error,
        startedAt: new Date(),
      },
    });
  }
  return { documentId, version };
}

async function invoiceWith(statuses: VersionStatus[]): Promise<string> {
  return seedDocument(prisma, {
    versions: statuses.map((status, i) => ({ versionNo: i + 1, status })),
  });
}

describe("POST /documents/:id/retry — failed current version", () => {
  it("returns 202 with the document summary, status queued", async () => {
    const { documentId } = await failedInvoice();

    const res = await retry(app, documentId);

    expect(res.status).toBe(202);
    expect(res.body).toStrictEqual({
      id: documentId,
      type: "invoice",
      title: "Meridian invoice",
      currentVersion: 1,
      status: "queued",
      // A failed version has no values, so the re-queued one has nothing to count yet.
      progress: { pending: 0, approved: 0, corrected: 0, carriedOver: 0, total: 0 },
    });
  });

  it("re-queues the version with attempts reset and error, lease and claim token cleared", async () => {
    const { documentId } = await failedInvoice();

    await retry(app, documentId);

    expect(await versionRow(documentId, 1)).toMatchObject({
      status: "queued",
      attempts: 0,
      lastError: null,
      leaseExpiresAt: null,
      claimToken: null,
    });
  });

  it("keeps the same version row with its PDF and parsed text; no new version is created", async () => {
    const { documentId, version: before } = await failedInvoice();

    await retry(app, documentId);

    const after = await versionRow(documentId, 1);
    expect(after.id).toBe(before.id);
    expect(after.parsedText).toBe(before.parsedText);
    expect(Buffer.compare(Buffer.from(after.pdf), Buffer.from(before.pdf))).toBe(0);
    expect(after.createdAt).toEqual(before.createdAt);
    expect(await prisma.documentVersion.count({ where: { documentId } })).toBe(1);
  });

  it("puts one extraction job on the queue whose id is the version's id", async () => {
    const { documentId, version } = await failedInvoice();

    await retry(app, documentId);

    expect((await jobs.getJob(version.id))?.data).toEqual({ versionId: version.id });
    expect(await jobs.count()).toBe(1);
  });

  it("keeps the earlier failed attempt rows as history", async () => {
    const { documentId, version } = await failedInvoice();
    const attemptsBefore = await prisma.extractionAttempt.findMany({
      where: { versionId: version.id },
      orderBy: { startedAt: "asc" },
    });

    await retry(app, documentId);

    expect(
      await prisma.extractionAttempt.findMany({
        where: { versionId: version.id },
        orderBy: { startedAt: "asc" },
      }),
    ).toEqual(attemptsBefore);
    expect(attemptsBefore).toHaveLength(2);
  });

  it("retries a failed current version while leaving the earlier extracted version untouched", async () => {
    const { documentId } = await failedInvoice({ earlier: ["extracted"] });
    const v1Before = await versionRow(documentId, 1);

    const res = await retry(app, documentId);

    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ currentVersion: 2, status: "queued" });
    expect(await versionRow(documentId, 1)).toStrictEqual(v1Before);
    expect((await versionRow(documentId, 2)).status).toBe("queued");
  });

  it("is reflected as queued by GET /documents and GET /documents/:id", async () => {
    const { documentId } = await failedInvoice();

    const retried = await retry(app, documentId);
    const list = await request(app).get("/documents");
    const detail = await request(app).get(`/documents/${documentId}`);

    expect(list.body).toStrictEqual([retried.body]);
    expect(detail.body).toMatchObject({
      currentVersion: 1,
      version: { versionNo: 1, status: "queued", lastError: null },
    });
  });
});

describe("POST /documents/:id/retry — not retryable, nothing changes", () => {
  it.each<VersionStatus>(["queued", "extracting", "extracted", "superseded"])(
    "returns 409 NOT_RETRYABLE naming the status when the current version is %s",
    async (status) => {
      const documentId = await invoiceWith([status]);

      const res = await retry(app, documentId);

      expect(res.status).toBe(409);
      expect(res.body.error).toMatchObject({
        code: "NOT_RETRYABLE",
        message: expect.stringContaining(status),
      });
    },
  );

  it.each<VersionStatus>(["queued", "extracting", "extracted", "superseded"])(
    "leaves a %s current version's row exactly as it was and enqueues nothing",
    async (status) => {
      const documentId = await invoiceWith([status]);
      // A live claim must survive a refused retry, or a running worker would lose its fencing.
      const before = await prisma.documentVersion.update({
        where: { documentId_versionNo: { documentId, versionNo: 1 } },
        data: {
          attempts: 1,
          claimToken: randomUUID(),
          leaseExpiresAt: new Date(Date.now() + 60_000),
        },
      });

      await retry(app, documentId);

      expect(await versionRow(documentId, 1)).toStrictEqual(before);
      expect(await jobs.count()).toBe(0);
    },
  );

  it.each<VersionStatus>(["queued", "extracting", "extracted"])(
    "never retries an older failed version when the newer current version is %s",
    async (status) => {
      const documentId = await invoiceWith(["failed", status]);
      const v1Before = await versionRow(documentId, 1);
      const v2Before = await versionRow(documentId, 2);

      const res = await retry(app, documentId);

      expect(res.status).toBe(409);
      expect(res.body.error).toMatchObject({ code: "NOT_RETRYABLE" });
      expect(await versionRow(documentId, 1)).toStrictEqual(v1Before);
      expect(await versionRow(documentId, 2)).toStrictEqual(v2Before);
      expect(await jobs.count()).toBe(0);
    },
  );

  it("returns 404 NOT_FOUND for an unknown document and queues nothing", async () => {
    const res = await retry(app, "doc-does-not-exist");

    expect(res.status).toBe(404);
    expect(res.body.error).toMatchObject({ code: "NOT_FOUND", message: expect.any(String) });
    expect(await jobs.count()).toBe(0);
  });
});

describe("POST /documents/:id/retry — concurrency", () => {
  it("accepts exactly one of two simultaneous retries; the other gets 409", async () => {
    const { documentId, version } = await failedInvoice();

    const responses = await Promise.all([retry(app, documentId), retry(app, documentId)]);

    expect(responses.map(({ status }) => status).sort()).toEqual([202, 409]);
    const refused = responses.find(({ status }) => status === 409)!;
    expect(refused.body.error).toMatchObject({ code: "NOT_RETRYABLE" });
    expect(await versionRow(documentId, 1)).toMatchObject({ status: "queued", attempts: 0 });
    expect(await jobs.count()).toBe(1);
    expect(await jobs.getJob(version.id)).toBeDefined();
  });

  // Holds the document row lock so both requests queue up behind it in a known order, then
  // releases it. Postgres grants waiting row locks first come, first served.
  async function inOrderBehindLock<A, B>(
    documentId: string,
    first: () => Promise<A>,
    second: () => Promise<B>,
  ): Promise<[A, B]> {
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => (locked = resolve));
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM documents WHERE id = ${documentId} FOR UPDATE`;
        locked();
        await released;
      },
      { timeout: 20_000 },
    );
    await lockTaken;

    const lockWaiters = async () => {
      const [row] = await prisma.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE wait_event_type = 'Lock' AND datname = current_database()`;
      return row!.n;
    };
    const a = first();
    await waitFor(async () => (await lockWaiters()) === 1, { timeoutMs: 10_000, intervalMs: 20 });
    const b = second();
    await waitFor(async () => (await lockWaiters()) === 2, { timeoutMs: 10_000, intervalMs: 20 });
    release();
    await holder;
    return Promise.all([a, b]);
  }

  it("refuses a retry that lands just after a new version replaced the failed one", async () => {
    const { documentId, version: v1 } = await failedInvoice();

    const [upload, retried] = await inOrderBehindLock(
      documentId,
      async () => uploadVersion(documentId),
      async () => retry(app, documentId),
    );

    expect(upload.status).toBe(201);
    expect(retried.status).toBe(409);
    expect(await statusesOf(documentId)).toEqual([
      [1, "failed"],
      [2, "queued"],
    ]);
    expect(await jobs.getJob(v1.id)).toBeUndefined();
  });

  it("lets a new version supersede a retry that landed just before it", async () => {
    const { documentId } = await failedInvoice();

    const [retried, upload] = await inOrderBehindLock(
      documentId,
      async () => retry(app, documentId),
      async () => uploadVersion(documentId),
    );

    expect(retried.status).toBe(202);
    expect(upload.status).toBe(201);
    expect(await statusesOf(documentId)).toEqual([
      [1, "superseded"],
      [2, "queued"],
    ]);
  });
});

describe("POST /documents/:id/retry — Redis unavailable", () => {
  beforeEach(() => {
    // The queue's error listener and enqueue warnings are expected noise here.
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("still returns 202 promptly with the version queued in Postgres for the reconciler", async () => {
    const downRedis = producerClient(`redis://127.0.0.1:${await closedPort()}`);
    const offline = buildApp(prisma, { queue: new ExtractionQueue(downRedis) });
    const { documentId } = await failedInvoice();

    try {
      const start = performance.now();
      const res = await retry(offline, documentId);
      const elapsedMs = performance.now() - start;

      expect(res.status).toBe(202);
      expect(res.body).toMatchObject({ currentVersion: 1, status: "queued" });
      expect(elapsedMs, "retry with Redis down should return well under a second").toBeLessThan(
        1_000,
      );
      expect(await versionRow(documentId, 1)).toMatchObject({ status: "queued", attempts: 0 });
    } finally {
      downRedis.disconnect();
    }
  });
});
