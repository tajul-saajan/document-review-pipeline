import { randomUUID } from "node:crypto";
import { EXTRACTION_QUEUE, type ExtractionJob, extractionJobOptions } from "@lomi/contracts";
import { Prisma, type PrismaClient } from "@lomi/db";
import { createTestPrisma, createTestRedis, resetDatabase, waitFor } from "@lomi/testing";
import { Queue, Worker } from "bullmq";
import type { Redis } from "ioredis";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Reconciler } from "../../src/extraction/reconciler.js";
import { ExtractionRepository } from "../../src/extraction/repository.js";
import { ExtractionService } from "../../src/extraction/service.js";
import {
  blockingParser,
  expireLease,
  getAttempts,
  getVersion,
  inThePast,
  inTheFuture,
  noFieldsExtractor,
  seedVersion,
} from "./helpers.js";

const MAX_ATTEMPTS = 3;
const LEASE_MS = 60_000;

let prisma: PrismaClient;
let repository: ExtractionRepository;
let redis: Redis;
let queue: Queue<ExtractionJob>;
let workers: Worker<ExtractionJob>[] = [];
let workerConnections: Redis[] = [];

beforeAll(() => {
  prisma = createTestPrisma();
  repository = new ExtractionRepository(prisma);
  redis = createTestRedis();
  queue = new Queue<ExtractionJob>(EXTRACTION_QUEUE, { connection: redis });
});

afterAll(async () => {
  await queue.close();
  await redis.quit();
  await prisma.$disconnect();
});

beforeEach(async () => {
  await resetDatabase(prisma);
  await redis.flushall();
});

afterEach(async () => {
  await Promise.all(workers.map((worker) => worker.close()));
  await Promise.all(workerConnections.map((connection) => connection.quit()));
  workers = [];
  workerConnections = [];
});

async function queuedJobIds(): Promise<string[]> {
  const jobs = await queue.getJobs(["waiting", "delayed", "prioritized", "active"]);
  return jobs.map((job) => job.id!).sort();
}

// The versions jobs are waiting for, whatever their job id (a reclaim carries the attempt).
async function waitingVersionIds(): Promise<string[]> {
  const jobs = await queue.getJobs(["waiting", "delayed", "prioritized"]);
  return jobs.map((job) => job.data.versionId).sort();
}

// The worker process as main.ts wires it, with a fake parser in place of the PDF/LLM call.
function startWorker(parse: (pdf: Uint8Array) => Promise<string>) {
  const service = new ExtractionService(prisma, repository, parse, noFieldsExtractor, {
    leaseMs: LEASE_MS,
    maxAttempts: MAX_ATTEMPTS,
  });
  const connection = createTestRedis();
  const worker = new Worker<ExtractionJob>(
    EXTRACTION_QUEUE,
    async ({ data: { versionId } }) => {
      await service.process(versionId);
    },
    { connection },
  );
  workers.push(worker);
  workerConnections.push(connection);
  return worker;
}

describe("reconciler: expired leases at the attempt cap", () => {
  it("re-enqueues an expired lease below the cap and leaves it claimable", async () => {
    const versionId = await seedVersion(prisma, {
      status: "extracting",
      attempts: MAX_ATTEMPTS - 1,
      leaseExpiresAt: inThePast(),
      claimToken: randomUUID(),
    });

    await new Reconciler(repository, queue, MAX_ATTEMPTS).runOnce();

    expect(await waitingVersionIds()).toEqual([versionId]);
    expect((await getVersion(prisma, versionId)).status).toBe("extracting");
    expect(await repository.claim(versionId, LEASE_MS, MAX_ATTEMPTS)).not.toBeNull();
  });

  it("fails an expired lease at the cap with worker_crashed_repeatedly and does not enqueue it", async () => {
    const versionId = await seedVersion(prisma, {
      status: "extracting",
      attempts: MAX_ATTEMPTS,
      leaseExpiresAt: inThePast(),
      claimToken: randomUUID(),
    });

    await new Reconciler(repository, queue, MAX_ATTEMPTS).runOnce();

    const version = await getVersion(prisma, versionId);
    expect(version.status).toBe("failed");
    expect(version.lastError).toBe("worker_crashed_repeatedly");
    expect(version.leaseExpiresAt).toBeNull();
    expect(version.claimToken).toBeNull();
    expect(await queuedJobIds()).toEqual([]);

    const attempts = await getAttempts(prisma, versionId);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({ outcome: "failed", error: "worker_crashed_repeatedly" });
  });

  it("leaves a live lease alone even at the cap", async () => {
    const versionId = await seedVersion(prisma, {
      status: "extracting",
      attempts: MAX_ATTEMPTS,
      leaseExpiresAt: inTheFuture(),
      claimToken: randomUUID(),
    });

    await new Reconciler(repository, queue, MAX_ATTEMPTS).runOnce();

    expect((await getVersion(prisma, versionId)).status).toBe("extracting");
    expect(await queuedJobIds()).toEqual([]);
  });

  it("leaves no expired lease behind: each is either enqueued or failed", async () => {
    const ids = await Promise.all(
      [0, 1, MAX_ATTEMPTS - 1, MAX_ATTEMPTS, MAX_ATTEMPTS + 2].map((attempts) =>
        seedVersion(prisma, {
          status: "extracting",
          attempts,
          leaseExpiresAt: inThePast(),
          claimToken: randomUUID(),
        }),
      ),
    );

    await new Reconciler(repository, queue, MAX_ATTEMPTS).runOnce();

    const enqueued = new Set(await waitingVersionIds());
    for (const id of ids) {
      const { status } = await getVersion(prisma, id);
      const handled = enqueued.has(id) !== (status === "failed");
      expect(handled, `version ${id} (${status}): exactly one of enqueued/failed`).toBe(true);
    }
  });

  it("ends a version that crashes the worker on every attempt as failed after the cap", async () => {
    const versionId = await seedVersion(prisma);
    const reconciler = new Reconciler(repository, queue, MAX_ATTEMPTS);

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      expect(await repository.claim(versionId, LEASE_MS, MAX_ATTEMPTS)).not.toBeNull();
      await expireLease(prisma, versionId); // the worker dies mid-extraction
    }
    await reconciler.runOnce();

    const version = await getVersion(prisma, versionId);
    expect(version.status).toBe("failed");
    expect(version.lastError).toBe("worker_crashed_repeatedly");
    expect(version.attempts).toBe(MAX_ATTEMPTS);
    expect(await repository.claim(versionId, LEASE_MS, MAX_ATTEMPTS)).toBeNull();
  });
});

describe("recovery after a worker is killed mid-extraction (Redis intact)", () => {
  // Without a flush, the killed worker's job is still `active` in Redis, holding a BullMQ lock
  // that outlives the process (30s) until BullMQ's stalled check frees it (up to ~60s). Recovery
  // must not wait for that: it is driven by the Postgres lease.
  it("re-delivers the version at once although the dead worker's job is still active", async () => {
    const versionId = await seedVersion(prisma, {
      status: "extracting",
      attempts: 1,
      leaseExpiresAt: inThePast(),
      claimToken: randomUUID(),
    });

    // The dead worker's footprint: its job taken (active, locked) and never finished.
    await queue.add("extract", { versionId }, extractionJobOptions(versionId));
    const deadConnection = createTestRedis();
    const dead = new Worker<ExtractionJob>(EXTRACTION_QUEUE, null, {
      connection: deadConnection,
      autorun: false,
    });
    workers.push(dead);
    workerConnections.push(deadConnection);
    const abandoned = await dead.getNextJob("dead-worker-token");
    expect(abandoned?.id).toBe(versionId);
    expect(await queue.getActiveCount()).toBe(1);

    // Restart: reconciler passes, repeated as they are every 10s.
    const reconciler = new Reconciler(repository, queue, MAX_ATTEMPTS);
    await reconciler.runOnce();
    await reconciler.runOnce();

    expect(await waitingVersionIds()).toEqual([versionId]);

    startWorker(async () => "recovered text");
    // Well inside BullMQ's 30s lock: only the reconciler's job can have done this.
    await waitFor(async () => (await getVersion(prisma, versionId)).status === "extracted", {
      timeoutMs: 10_000,
    });

    const version = await getVersion(prisma, versionId);
    expect(version.parsedText).toBe("recovered text");
    expect(version.attempts).toBe(2);
    const attempts = await getAttempts(prisma, versionId);
    expect(attempts.map(({ outcome }) => outcome)).toEqual(["succeeded"]);
  });
});

// Postgres dropping the connection mid-run, as a whole-stack restart does. The drop is simulated at
// the success write with the error Prisma raises for it (verified against a real server:
// PrismaClientKnownRequestError P1017 inside a transaction); everything else is real.
class ConnectionDroppingRepository extends ExtractionRepository {
  private dropped = false;

  override async markExtracted(...args: Parameters<ExtractionRepository["markExtracted"]>) {
    if (!this.dropped) {
      this.dropped = true;
      throw new Prisma.PrismaClientKnownRequestError("Server has closed the connection.", {
        code: "P1017",
        clientVersion: "test",
      });
    }
    return super.markExtracted(...args);
  }
}

describe("recovery after Postgres drops the connection mid-extraction", () => {
  it("leaves the version to its lease instead of failing it, and the reclaim extracts it", async () => {
    const versionId = await seedVersion(prisma);
    const interrupted = new ExtractionService(
      prisma,
      new ConnectionDroppingRepository(prisma),
      async () => "parsed text",
      noFieldsExtractor,
      { leaseMs: LEASE_MS, maxAttempts: MAX_ATTEMPTS },
    );

    expect(await interrupted.process(versionId)).toBe("skipped");

    // Not failed, nothing written: the version waits for its lease like a crashed run.
    const waiting = await getVersion(prisma, versionId);
    expect(waiting.status).toBe("extracting");
    expect(waiting.attempts).toBe(1);
    expect(waiting.lastError).toBeNull();
    expect(await getAttempts(prisma, versionId)).toEqual([]);

    // Lease expires; the reconciler reclaims it and a worker finishes it.
    await expireLease(prisma, versionId);
    await new Reconciler(repository, queue, MAX_ATTEMPTS).runOnce();
    startWorker(async () => "recovered text");
    await waitFor(async () => (await getVersion(prisma, versionId)).status === "extracted");

    const done = await getVersion(prisma, versionId);
    expect(done.attempts).toBe(2);
    expect(done.parsedText).toBe("recovered text");
    const attempts = await getAttempts(prisma, versionId);
    expect(attempts.map(({ outcome }) => outcome)).toEqual(["succeeded"]);
  });
});

describe("recovery after Redis FLUSHALL and a worker killed mid-extraction", () => {
  it("re-enqueues unfinished versions from Postgres and a new worker completes them", async () => {
    // Already done before the flush: must be left exactly as it was.
    const doneId = await seedVersion(prisma);
    await new ExtractionService(prisma, repository, async () => "done text", noFieldsExtractor, {
      leaseMs: LEASE_MS,
      maxAttempts: MAX_ATTEMPTS,
    }).process(doneId);

    // Uploaded and enqueued, but the job is lost in the flush.
    const queuedId = await seedVersion(prisma);
    await queue.add("extract", { versionId: queuedId }, extractionJobOptions(queuedId));

    // Mid-extraction when its worker was killed: the run never finishes on its own.
    const killedId = await seedVersion(prisma);
    const killed = blockingParser();
    const killedRun = new ExtractionService(prisma, repository, killed.parse, noFieldsExtractor, {
      leaseMs: LEASE_MS,
      maxAttempts: MAX_ATTEMPTS,
    }).process(killedId);
    await killed.started;

    await redis.flushall();
    await expireLease(prisma, killedId);

    // Restart: reconciler pass on startup, then a fresh worker.
    await new Reconciler(repository, queue, MAX_ATTEMPTS).runOnce();
    startWorker(async () => "recovered text");

    await waitFor(async () => {
      const [queued, recovered] = await Promise.all([
        getVersion(prisma, queuedId),
        getVersion(prisma, killedId),
      ]);
      return queued.status === "extracted" && recovered.status === "extracted";
    });

    for (const id of [queuedId, killedId]) {
      const version = await getVersion(prisma, id);
      expect(version.parsedText).toBe("recovered text");
      const attempts = await getAttempts(prisma, id);
      expect(attempts.map(({ outcome }) => outcome)).toEqual(["succeeded"]);
    }
    const done = await getVersion(prisma, doneId);
    expect(done.status).toBe("extracted");
    expect(done.parsedText).toBe("done text");
    expect(await getAttempts(prisma, doneId)).toHaveLength(1);

    // The killed run's process "comes back" (e.g. it was only paused): it changes nothing.
    killed.succeed("stale text");
    expect(await killedRun).toBe("skipped");
    expect((await getVersion(prisma, killedId)).parsedText).toBe("recovered text");
    expect(await getAttempts(prisma, killedId)).toHaveLength(1);
  });

  it("extracts a version once however many times it is enqueued", async () => {
    const versionId = await seedVersion(prisma);
    const reconciler = new Reconciler(repository, queue, MAX_ATTEMPTS);
    await queue.add("extract", { versionId }, extractionJobOptions(versionId));
    await reconciler.runOnce();
    await reconciler.runOnce();

    startWorker(async () => "text");
    startWorker(async () => "text");
    await waitFor(async () => (await getVersion(prisma, versionId)).status === "extracted");
    // A late duplicate after completion (job ids are freed once finished).
    await queue.add("extract", { versionId }, extractionJobOptions(versionId));
    await waitFor(async () => (await queuedJobIds()).length === 0);

    expect(await getAttempts(prisma, versionId)).toHaveLength(1);
    expect((await getVersion(prisma, versionId)).attempts).toBe(1);
  });
});
