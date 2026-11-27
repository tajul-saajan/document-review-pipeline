import type { PrismaClient } from "@lomi/db";
import { describe, expect, it, vi } from "vitest";
import type { ExtractionRepository } from "../../src/extraction/repository.js";
import { ExtractionService } from "../../src/extraction/service.js";

// Branching only. Claims, fencing and transactions against a real database are covered in
// test/integration; every repository method mocked here is exercised there.

const VERSION_ID = "8f6a0c2e-4b1d-4e7a-9c3f-2d5b6a7e8f90";
const TOKEN = "c0ffee00-0000-4000-8000-000000000001";

function setup({
  claim = TOKEN as string | null,
  parse = async (_pdf: Uint8Array) => "parsed text",
  markExtracted = true,
  markFailed = true,
} = {}) {
  const repository = {
    claim: vi.fn().mockResolvedValue(claim),
    renewLease: vi.fn().mockResolvedValue(true),
    findForExtraction: vi
      .fn()
      .mockResolvedValue({ pdf: new Uint8Array([1]), document: { type: "invoice" } }),
    markExtracted: vi.fn().mockResolvedValue(markExtracted),
    markFailed: vi.fn().mockResolvedValue(markFailed),
    recordAttempt: vi.fn().mockResolvedValue(undefined),
    createValues: vi.fn().mockResolvedValue(undefined),
  };
  const extractor = {
    extract: vi.fn().mockResolvedValue({
      model: "fake-model",
      prompt: "fake prompt",
      rawResponse: {},
      output: { fields: [] },
    }),
  };
  // A transaction runner, not a Prisma mock: it hands the callback a client and propagates
  // its rejection, which is all the service relies on.
  const prisma = {
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn({}),
  } as unknown as PrismaClient;
  const parsePdf = vi.fn(parse);
  const service = new ExtractionService(
    prisma,
    repository as unknown as ExtractionRepository,
    parsePdf,
    extractor,
    { leaseMs: 60_000, maxAttempts: 3 },
  );
  return { service, repository, parsePdf, extractor };
}

describe("ExtractionService.process", () => {
  it("skips without parsing or writing anything when the claim is lost", async () => {
    const { service, repository, parsePdf } = setup({ claim: null });

    expect(await service.process(VERSION_ID)).toBe("skipped");
    expect(parsePdf).not.toHaveBeenCalled();
    expect(repository.markExtracted).not.toHaveBeenCalled();
    expect(repository.markFailed).not.toHaveBeenCalled();
    expect(repository.recordAttempt).not.toHaveBeenCalled();
  });

  it("records a succeeded attempt when extraction completes", async () => {
    const { service, repository } = setup();

    expect(await service.process(VERSION_ID)).toBe("extracted");
    expect(repository.markExtracted).toHaveBeenCalledWith(
      VERSION_ID,
      TOKEN,
      "parsed text",
      expect.anything(),
    );
    expect(repository.recordAttempt).toHaveBeenCalledWith(
      expect.objectContaining({ versionId: VERSION_ID, outcome: "succeeded" }),
      expect.anything(),
    );
  });

  it("returns failed and records a failed attempt when parsing throws", async () => {
    const { service, repository } = setup({
      parse: async () => {
        throw new Error("Invalid PDF structure");
      },
    });

    expect(await service.process(VERSION_ID)).toBe("failed");
    expect(repository.markExtracted).not.toHaveBeenCalled();
    expect(repository.markFailed).toHaveBeenCalledWith(
      VERSION_ID,
      TOKEN,
      "Invalid PDF structure",
      undefined,
      expect.anything(),
    );
    expect(repository.recordAttempt).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "failed", error: "Invalid PDF structure" }),
      expect.anything(),
    );
  });

  it("treats a non-Error rejection as a failure with its string form", async () => {
    const { service, repository } = setup({
      parse: () => Promise.reject("boom"),
    });

    expect(await service.process(VERSION_ID)).toBe("failed");
    expect(repository.markFailed).toHaveBeenCalledWith(
      VERSION_ID,
      TOKEN,
      "boom",
      undefined,
      expect.anything(),
    );
  });

  it("skips and records no attempt when the lease is lost at the success write", async () => {
    const { service, repository } = setup({ markExtracted: false });

    expect(await service.process(VERSION_ID)).toBe("skipped");
    expect(repository.recordAttempt).not.toHaveBeenCalled();
    expect(repository.markFailed).not.toHaveBeenCalled();
  });

  it("skips and records no attempt when the lease is lost at the failure write", async () => {
    const { service, repository } = setup({
      parse: async () => {
        throw new Error("LLM timeout");
      },
      markFailed: false,
    });

    expect(await service.process(VERSION_ID)).toBe("skipped");
    expect(repository.recordAttempt).not.toHaveBeenCalled();
  });
});
