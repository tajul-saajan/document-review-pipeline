import { randomUUID } from "node:crypto";
import { EXTRACTION_QUEUE, type ExtractionJob } from "@lomi/contracts";
import type { DocumentType } from "@lomi/core";
import type { PrismaClient } from "@lomi/db";
import { createTestPrisma, createTestRedis, fixturePdf, resetDatabase } from "@lomi/testing";
import { Queue } from "bullmq";
import type { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Extractor, LlmExtraction } from "../../src/extraction/llm.js";
import { parsePdf } from "../../src/extraction/pdf.js";
import { Reconciler } from "../../src/extraction/reconciler.js";
import { ExtractionRepository } from "../../src/extraction/repository.js";
import { ExtractionService } from "../../src/extraction/service.js";
import {
  blockingParser,
  cannedExtractor,
  getAttempts,
  getValues,
  getVersion,
  inThePast,
  inTheFuture,
  invoiceAnswers,
  seedVersion,
} from "./helpers.js";

// Decided policy (docs/decisions.md, "New version during extraction"): a new upload supersedes
// any earlier version still queued or extracting, in one transaction that sets the status to
// `superseded` and clears the claim token and lease. The worker must then leave that version
// alone: an in-flight run stores nothing and records nothing, and the reconciler never brings
// it back. The supersede here is the same row change the API makes.

const MAX_ATTEMPTS = 3;
const LEASE_MS = 60_000;

let prisma: PrismaClient;
let repository: ExtractionRepository;
let redis: Redis;
let queue: Queue<ExtractionJob>;
let invoiceText: string;

beforeAll(async () => {
  prisma = createTestPrisma();
  repository = new ExtractionRepository(prisma);
  redis = createTestRedis();
  queue = new Queue<ExtractionJob>(EXTRACTION_QUEUE, { connection: redis });
  invoiceText = await parsePdf(fixturePdf("invoice-001.pdf"));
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

// Mirrors DocumentRepository.createNextVersion's update of an earlier in-progress version.
async function supersede(versionId: string): Promise<void> {
  await prisma.$executeRaw`
    UPDATE document_versions
    SET status = 'superseded', claim_token = NULL, lease_expires_at = NULL, updated_at = now()
    WHERE id = ${versionId}::uuid AND status IN ('queued', 'extracting')`;
}

function serviceWith(
  parse: (pdf: Uint8Array) => Promise<string>,
  extractor: Extractor = cannedExtractor({ fields: invoiceAnswers() }).extractor,
  leaseMs = LEASE_MS,
) {
  return new ExtractionService(prisma, repository, parse, extractor, {
    leaseMs,
    maxAttempts: MAX_ATTEMPTS,
  });
}

// A fake LLM that blocks until the test releases it, returning correct invoice answers: if a
// superseded run were allowed to write, it would store a full set of values.
function blockingExtractor() {
  let resolveStarted!: () => void;
  let release!: () => void;
  let failWith!: (err: Error) => void;
  const started = new Promise<void>((resolve) => (resolveStarted = resolve));
  const gate = new Promise<void>((resolve, reject) => {
    release = resolve;
    failWith = reject;
  });
  const extractor: Extractor = {
    extract: async (type: DocumentType, documentText: string): Promise<LlmExtraction> => {
      resolveStarted();
      await gate;
      const output = { fields: invoiceAnswers() };
      return {
        model: "fake-claude",
        prompt: `Extract ${type} fields from:\n${documentText}`,
        rawResponse: { content: [{ type: "text", text: JSON.stringify(output) }] },
        output,
      };
    },
  };
  return { extractor, started, release: () => release(), fail: (err: Error) => failWith(err) };
}

async function expectUntouchedSuperseded(versionId: string): Promise<void> {
  const version = await getVersion(prisma, versionId);
  expect(version).toMatchObject({
    status: "superseded",
    claimToken: null,
    leaseExpiresAt: null,
    parsedText: null,
    lastError: null,
  });
  expect(await getValues(prisma, versionId)).toEqual([]);
  expect(await getAttempts(prisma, versionId)).toEqual([]);
}

describe("a run in flight when its version is superseded", () => {
  it("stores no values and records no attempt when parsing finishes after the supersede", async () => {
    const versionId = await seedVersion(prisma, { pdfFile: "invoice-001.pdf" });
    const parser = blockingParser();
    const run = serviceWith(parser.parse).process(versionId);
    await parser.started;

    await supersede(versionId);
    parser.succeed(invoiceText);

    expect(await run).toBe("skipped");
    await expectUntouchedSuperseded(versionId);
  });

  it("stores no values and records no attempt when the LLM answers after the supersede", async () => {
    const versionId = await seedVersion(prisma, { pdfFile: "invoice-001.pdf" });
    const llm = blockingExtractor();
    const run = serviceWith(parsePdf, llm.extractor).process(versionId);
    await llm.started;

    await supersede(versionId);
    llm.release();

    expect(await run).toBe("skipped");
    await expectUntouchedSuperseded(versionId);
  });

  it("does not turn a superseded version into failed when parsing then fails", async () => {
    const versionId = await seedVersion(prisma, { pdfFile: "invoice-001.pdf" });
    const parser = blockingParser();
    const run = serviceWith(parser.parse).process(versionId);
    await parser.started;

    await supersede(versionId);
    parser.fail(new Error("bad XRef entry"));

    expect(await run).toBe("skipped");
    await expectUntouchedSuperseded(versionId);
  });

  it("does not turn a superseded version into failed when the LLM call then fails", async () => {
    const versionId = await seedVersion(prisma, { pdfFile: "invoice-001.pdf" });
    const llm = blockingExtractor();
    const run = serviceWith(parsePdf, llm.extractor).process(versionId);
    await llm.started;

    await supersede(versionId);
    llm.fail(new Error("LLM request failed: 529 overloaded_error"));

    expect(await run).toBe("skipped");
    await expectUntouchedSuperseded(versionId);
  });

  it("does not renew the lease of a superseded version while the run is still going", async () => {
    // Short lease so several renewal ticks (every lease/3) fire while the run is blocked.
    const leaseMs = 300;
    const versionId = await seedVersion(prisma, { pdfFile: "invoice-001.pdf" });
    const parser = blockingParser();
    const run = serviceWith(parser.parse, undefined, leaseMs).process(versionId);
    await parser.started;

    await supersede(versionId);
    await new Promise((resolve) => setTimeout(resolve, leaseMs * 2));

    const meanwhile = await getVersion(prisma, versionId);
    expect(meanwhile).toMatchObject({
      status: "superseded",
      leaseExpiresAt: null,
      claimToken: null,
    });

    parser.succeed(invoiceText);
    expect(await run).toBe("skipped");
    await expectUntouchedSuperseded(versionId);
  });
});

describe("a job for a version superseded before any worker picked it up", () => {
  it("is skipped without claiming, parsing or recording anything", async () => {
    const versionId = await seedVersion(prisma, { pdfFile: "invoice-001.pdf" });
    await supersede(versionId);
    let parsed = false;

    const result = await serviceWith(async () => {
      parsed = true;
      return invoiceText;
    }).process(versionId);

    expect(result).toBe("skipped");
    expect(parsed).toBe(false);
    await expectUntouchedSuperseded(versionId);
    expect((await getVersion(prisma, versionId)).attempts).toBe(0);
  });
});

describe("reconciler and superseded versions", () => {
  async function queuedJobIds(): Promise<string[]> {
    const jobs = await queue.getJobs(["waiting", "delayed", "prioritized", "active"]);
    return jobs.map((job) => job.id!).sort();
  }

  it("never enqueues a superseded version, while still enqueueing a queued one", async () => {
    const supersededId = await seedVersion(prisma, { status: "superseded" });
    const queuedId = await seedVersion(prisma);

    await new Reconciler(repository, queue, MAX_ATTEMPTS).runOnce();

    expect(await queuedJobIds()).toEqual([queuedId]);
    expect((await getVersion(prisma, supersededId)).status).toBe("superseded");
  });

  it.each([
    ["below the attempt cap", MAX_ATTEMPTS - 1],
    ["at the attempt cap", MAX_ATTEMPTS],
  ])(
    "neither enqueues nor fails a superseded version carrying an expired lease %s",
    async (_case, attempts) => {
      // Defensive: the API clears the lease, but a superseded row with leftovers from its old
      // claim must still never look reclaimable or crash-looped.
      const versionId = await seedVersion(prisma, {
        status: "superseded",
        attempts,
        leaseExpiresAt: inThePast(),
        claimToken: randomUUID(),
      });

      await new Reconciler(repository, queue, MAX_ATTEMPTS).runOnce();

      expect(await queuedJobIds()).toEqual([]);
      const version = await getVersion(prisma, versionId);
      expect(version.status).toBe("superseded");
      expect(version.lastError).toBeNull();
      expect(await getAttempts(prisma, versionId)).toEqual([]);
    },
  );

  it("neither enqueues nor fails a superseded version with a live lease", async () => {
    const versionId = await seedVersion(prisma, {
      status: "superseded",
      attempts: MAX_ATTEMPTS,
      leaseExpiresAt: inTheFuture(),
      claimToken: randomUUID(),
    });

    await new Reconciler(repository, queue, MAX_ATTEMPTS).runOnce();

    expect(await queuedJobIds()).toEqual([]);
    expect((await getVersion(prisma, versionId)).status).toBe("superseded");
  });

  it("does not let a worker claim a superseded version whose old lease has expired", async () => {
    const versionId = await seedVersion(prisma, {
      status: "superseded",
      attempts: 1,
      leaseExpiresAt: inThePast(),
      claimToken: randomUUID(),
    });

    expect(await repository.claim(versionId, LEASE_MS, MAX_ATTEMPTS)).toBeNull();
    expect((await getVersion(prisma, versionId)).status).toBe("superseded");
  });
});
