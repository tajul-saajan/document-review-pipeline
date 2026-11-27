import type { PrismaClient } from "@lomi/db";
import { createTestPrisma, resetDatabase } from "@lomi/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parsePdf } from "../../src/extraction/pdf.js";
import { ExtractionRepository } from "../../src/extraction/repository.js";
import { ExtractionService } from "../../src/extraction/service.js";
import {
  blockingParser,
  expireLease,
  getAttempts,
  getVersion,
  noFieldsExtractor,
  seedVersion,
} from "./helpers.js";

const MAX_ATTEMPTS = 3;
// Long enough that no renewal fires during a test unless the test asks for a short lease.
const LEASE_MS = 60_000;

let prisma: PrismaClient;
let repository: ExtractionRepository;

function serviceWith(
  parse: (pdf: Uint8Array) => Promise<string>,
  { leaseMs = LEASE_MS, maxAttempts = MAX_ATTEMPTS } = {},
) {
  return new ExtractionService(prisma, repository, parse, noFieldsExtractor, {
    leaseMs,
    maxAttempts,
  });
}

const parsesTo = (text: string) => async () => text;

beforeAll(() => {
  prisma = createTestPrisma();
  repository = new ExtractionRepository(prisma);
});

afterAll(async () => {
  await prisma.$disconnect();
});

beforeEach(async () => {
  await resetDatabase(prisma);
});

describe("claiming a version", () => {
  it("lets exactly one of many concurrent claims on a queued version win", async () => {
    const versionId = await seedVersion(prisma);

    const tokens = await Promise.all(
      Array.from({ length: 10 }, () => repository.claim(versionId, LEASE_MS, MAX_ATTEMPTS)),
    );

    expect(tokens.filter((token) => token !== null)).toHaveLength(1);
    const version = await getVersion(prisma, versionId);
    expect(version.status).toBe("extracting");
    expect(version.attempts).toBe(1);
  });

  it("does not claim a version whose lease is still live", async () => {
    const versionId = await seedVersion(prisma);
    await repository.claim(versionId, LEASE_MS, MAX_ATTEMPTS);

    expect(await repository.claim(versionId, LEASE_MS, MAX_ATTEMPTS)).toBeNull();
  });

  it.each(["extracted", "failed"] as const)(
    "does not claim a version that is %s",
    async (status) => {
      const versionId = await seedVersion(prisma, { status });

      expect(await repository.claim(versionId, LEASE_MS, MAX_ATTEMPTS)).toBeNull();
      expect((await getVersion(prisma, versionId)).status).toBe(status);
    },
  );
});

describe("processing a version", () => {
  it("parses a real fixture PDF and leaves the version extracted with one succeeded attempt", async () => {
    const versionId = await seedVersion(prisma, { pdfFile: "invoice-001.pdf" });

    const result = await serviceWith(parsePdf).process(versionId);

    expect(result).toBe("extracted");
    const version = await getVersion(prisma, versionId);
    expect(version.status).toBe("extracted");
    expect(version.parsedText).toContain("MERIDIAN OFFICE SUPPLIES LLC");
    expect(version.leaseExpiresAt).toBeNull();
    expect(version.claimToken).toBeNull();
    const attempts = await getAttempts(prisma, versionId);
    expect(attempts.map(({ outcome }) => outcome)).toEqual(["succeeded"]);
  });

  it("turns a parse error into a visible failed state with a failed attempt, without throwing", async () => {
    const versionId = await seedVersion(prisma);

    const result = await serviceWith(async () => {
      throw new Error("Invalid PDF structure");
    }).process(versionId);

    expect(result).toBe("failed");
    const version = await getVersion(prisma, versionId);
    expect(version.status).toBe("failed");
    expect(version.lastError).toBe("Invalid PDF structure");
    expect(version.leaseExpiresAt).toBeNull();
    const attempts = await getAttempts(prisma, versionId);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({ outcome: "failed", error: "Invalid PDF structure" });
  });

  it("fails a version whose PDF bytes the real parser cannot read", async () => {
    const versionId = await seedVersion(prisma);
    await prisma.documentVersion.update({
      where: { id: versionId },
      data: { pdf: new TextEncoder().encode("not a pdf") },
    });

    const result = await serviceWith(parsePdf).process(versionId);

    expect(result).toBe("failed");
    expect((await getVersion(prisma, versionId)).status).toBe("failed");
    expect(await getAttempts(prisma, versionId)).toHaveLength(1);
  });
});

describe("extracting the same version twice", () => {
  it("skips a second run after success, recording no second attempt and keeping the result", async () => {
    const versionId = await seedVersion(prisma);
    await serviceWith(parsesTo("first run")).process(versionId);

    const second = await serviceWith(parsesTo("second run")).process(versionId);

    expect(second).toBe("skipped");
    const version = await getVersion(prisma, versionId);
    expect(version.status).toBe("extracted");
    expect(version.parsedText).toBe("first run");
    expect(version.attempts).toBe(1);
    expect(await getAttempts(prisma, versionId)).toHaveLength(1);
  });

  it("skips a second run after failure, leaving the failure as the outcome", async () => {
    const versionId = await seedVersion(prisma);
    await serviceWith(async () => {
      throw new Error("LLM unavailable");
    }).process(versionId);

    const second = await serviceWith(parsesTo("would succeed")).process(versionId);

    expect(second).toBe("skipped");
    const version = await getVersion(prisma, versionId);
    expect(version.status).toBe("failed");
    expect(version.parsedText).toBeNull();
    expect(await getAttempts(prisma, versionId)).toHaveLength(1);
  });

  it("lets only one of two simultaneous runs extract, recording a single attempt", async () => {
    const versionId = await seedVersion(prisma);
    const first = blockingParser();
    const second = blockingParser();

    const runs = Promise.all([
      serviceWith(first.parse).process(versionId),
      serviceWith(second.parse).process(versionId),
    ]);
    await Promise.race([first.started, second.started]);
    first.succeed("text");
    second.succeed("text");
    const results = await runs;

    expect(results.sort()).toEqual(["extracted", "skipped"]);
    expect(await getAttempts(prisma, versionId)).toHaveLength(1);
    expect((await getVersion(prisma, versionId)).attempts).toBe(1);
  });
});

describe("a run fenced out by a reclaim", () => {
  // Run A claims, goes silent past its lease, and run B reclaims the version. When A wakes up,
  // it must not be able to decide the version's outcome or log an attempt against it.
  async function reclaimedFromStaleRun() {
    const versionId = await seedVersion(prisma);
    const stale = blockingParser();
    const staleRun = serviceWith(stale.parse).process(versionId);
    await stale.started;
    await expireLease(prisma, versionId);

    const current = blockingParser();
    const currentRun = serviceWith(current.parse).process(versionId);
    await current.started;
    return { versionId, stale, staleRun, current, currentRun };
  }

  it("cannot mark the version extracted while the reclaiming run is in flight", async () => {
    const { versionId, stale, staleRun, current, currentRun } = await reclaimedFromStaleRun();

    stale.succeed("stale text");

    expect(await staleRun).toBe("skipped");
    const version = await getVersion(prisma, versionId);
    expect(version.status).toBe("extracting");
    expect(version.parsedText).toBeNull();
    expect(await getAttempts(prisma, versionId)).toHaveLength(0);

    current.succeed("current text");
    expect(await currentRun).toBe("extracted");
  });

  it("cannot mark the version failed while the reclaiming run is in flight", async () => {
    const { versionId, stale, staleRun, current, currentRun } = await reclaimedFromStaleRun();

    stale.fail(new Error("stale LLM timeout"));

    expect(await staleRun).toBe("skipped");
    const version = await getVersion(prisma, versionId);
    expect(version.status).toBe("extracting");
    expect(version.lastError).toBeNull();
    expect(await getAttempts(prisma, versionId)).toHaveLength(0);

    current.succeed("current text");
    expect(await currentRun).toBe("extracted");
  });

  it("cannot overwrite the outcome after the reclaiming run has finished", async () => {
    const { versionId, stale, staleRun, current, currentRun } = await reclaimedFromStaleRun();
    current.succeed("current text");
    expect(await currentRun).toBe("extracted");

    stale.succeed("stale text");

    expect(await staleRun).toBe("skipped");
    const version = await getVersion(prisma, versionId);
    expect(version.status).toBe("extracted");
    expect(version.parsedText).toBe("current text");
    const attempts = await getAttempts(prisma, versionId);
    expect(attempts.map(({ outcome }) => outcome)).toEqual(["succeeded"]);
  });

  it("cannot flip a failure recorded by the reclaiming run into a success", async () => {
    const { versionId, stale, staleRun, current, currentRun } = await reclaimedFromStaleRun();
    current.fail(new Error("parse error"));
    expect(await currentRun).toBe("failed");

    stale.succeed("stale text");

    expect(await staleRun).toBe("skipped");
    const version = await getVersion(prisma, versionId);
    expect(version.status).toBe("failed");
    expect(version.parsedText).toBeNull();
    const attempts = await getAttempts(prisma, versionId);
    expect(attempts.map(({ outcome }) => outcome)).toEqual(["failed"]);
  });
});

describe("lease renewal", () => {
  it("keeps a slow but healthy run from being reclaimed past its original lease", async () => {
    const versionId = await seedVersion(prisma);
    const leaseMs = 300;
    const slow = blockingParser();
    const slowRun = serviceWith(slow.parse, { leaseMs }).process(versionId);
    await slow.started;

    await new Promise((resolve) => setTimeout(resolve, leaseMs * 3));

    const reclaimable = await repository.findReclaimable(MAX_ATTEMPTS);
    expect(reclaimable.map(({ id }) => id)).not.toContain(versionId);
    expect(await serviceWith(parsesTo("intruder"), { leaseMs }).process(versionId)).toBe("skipped");
    slow.succeed("slow text");
    expect(await slowRun).toBe("extracted");
    expect((await getVersion(prisma, versionId)).parsedText).toBe("slow text");
  });

  it("refuses to renew a lease for a token that no longer holds the version", async () => {
    const versionId = await seedVersion(prisma);
    const staleToken = await repository.claim(versionId, LEASE_MS, MAX_ATTEMPTS);
    await expireLease(prisma, versionId);
    const currentToken = await repository.claim(versionId, LEASE_MS, MAX_ATTEMPTS);

    expect(await repository.renewLease(versionId, staleToken!, LEASE_MS)).toBe(false);
    expect(await repository.renewLease(versionId, currentToken!, LEASE_MS)).toBe(true);
  });
});
