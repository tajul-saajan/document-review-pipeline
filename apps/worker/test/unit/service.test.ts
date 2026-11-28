import { Prisma, type PrismaClient } from "@lomi/db";
import { describe, expect, it, vi } from "vitest";
import { ExtractionError, type LlmExtraction } from "../../src/extraction/llm.js";
import type { ExtractionRepository } from "../../src/extraction/repository.js";
import { ExtractionService, isDatabaseUnavailable } from "../../src/extraction/service.js";

// Branching only. Claims, fencing and transactions against a real database are covered in
// test/integration; every repository method mocked here is exercised there.

const VERSION_ID = "8f6a0c2e-4b1d-4e7a-9c3f-2d5b6a7e8f90";
const TOKEN = "c0ffee00-0000-4000-8000-000000000001";

const LLM_RESULT = {
  model: "fake-model",
  prompt: "fake prompt",
  rawResponse: { stop_reason: "end_turn" },
  output: { fields: [] } as unknown,
};

function setup({
  claim = TOKEN as string | null,
  parse = async (_pdf: Uint8Array) => "parsed text",
  documentType = "invoice",
  extract = async (): Promise<LlmExtraction> => LLM_RESULT,
  markExtracted = true,
  markFailed = true,
} = {}) {
  const repository = {
    claim: vi.fn().mockResolvedValue(claim),
    renewLease: vi.fn().mockResolvedValue(true),
    findForExtraction: vi.fn().mockResolvedValue({
      pdf: new Uint8Array([1]),
      documentId: "doc-1",
      versionNo: 1,
      document: { type: documentType },
    }),
    markExtracted: vi.fn().mockResolvedValue(markExtracted),
    markFailed: vi.fn().mockResolvedValue(markFailed),
    recordAttempt: vi.fn().mockResolvedValue(undefined),
    createValues: vi.fn().mockResolvedValue(undefined),
    // Version 1: no earlier version to carry reviews from. Carry-over decisions are covered by
    // core's decideCarryOver tests and against a real database in test/integration/carry-over.
    findCarryOverSource: vi.fn().mockResolvedValue([]),
    createCarriedReviews: vi.fn().mockResolvedValue(undefined),
  };
  const extractor = { extract: vi.fn(extract) };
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

  it("fails a PDF with no text (e.g. a scan) without calling the LLM", async () => {
    const { service, repository, extractor } = setup({ parse: async () => " \n\t " });

    expect(await service.process(VERSION_ID)).toBe("failed");
    expect(extractor.extract).not.toHaveBeenCalled();
    expect(repository.createValues).not.toHaveBeenCalled();
    expect(repository.markFailed).toHaveBeenCalledWith(
      VERSION_ID,
      TOKEN,
      "The PDF has no extractable text (a scanned image?). OCR isn't supported.",
      " \n\t ",
      expect.anything(),
    );
    expect(repository.recordAttempt).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "failed" }),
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

describe("ExtractionService.process — LLM step", () => {
  it("fails with the extractor's debug data when the extractor throws an ExtractionError", async () => {
    const debug = {
      model: "claude-x",
      prompt: "the prompt",
      rawResponse: { stop_reason: "refusal" },
    };
    const { service, repository } = setup({
      extract: async () => {
        throw new ExtractionError("The model declined to extract this document.", debug);
      },
    });

    expect(await service.process(VERSION_ID)).toBe("failed");
    expect(repository.createValues).not.toHaveBeenCalled();
    expect(repository.markFailed).toHaveBeenCalledWith(
      VERSION_ID,
      TOKEN,
      "The model declined to extract this document.",
      "parsed text",
      expect.anything(),
    );
    expect(repository.recordAttempt).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "failed", ...debug }),
      expect.anything(),
    );
  });

  it("fails without throwing when the extractor rejects with a plain error", async () => {
    const { service, repository } = setup({
      extract: async () => {
        throw new Error("socket hang up");
      },
    });

    expect(await service.process(VERSION_ID)).toBe("failed");
    expect(repository.markFailed).toHaveBeenCalledWith(
      VERSION_ID,
      TOKEN,
      "socket hang up",
      "parsed text",
      expect.anything(),
    );
  });

  it("fails on malformed output with a readable reason and keeps the raw response", async () => {
    const { service, repository } = setup({
      extract: async () => ({ ...LLM_RESULT, output: { fields: [{ field: "po_number" }] } }),
    });

    expect(await service.process(VERSION_ID)).toBe("failed");
    expect(repository.createValues).not.toHaveBeenCalled();
    const error: string = repository.markFailed.mock.calls[0]![2];
    expect(error).toBeTruthy();
    // A readable sentence, not a serialised list of schema issues.
    expect(error).not.toMatch(/[[{]/);
    expect(repository.recordAttempt).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: "failed",
        error,
        model: LLM_RESULT.model,
        prompt: LLM_RESULT.prompt,
        rawResponse: LLM_RESULT.rawResponse,
      }),
      expect.anything(),
    );
  });

  it("fails an unknown document type without parsing or calling the LLM", async () => {
    const { service, repository, parsePdf, extractor } = setup({ documentType: "purchase_order" });

    expect(await service.process(VERSION_ID)).toBe("failed");
    expect(parsePdf).not.toHaveBeenCalled();
    expect(extractor.extract).not.toHaveBeenCalled();
    expect(repository.markFailed).toHaveBeenCalledWith(
      VERSION_ID,
      TOKEN,
      expect.stringContaining("purchase_order"),
      undefined,
      expect.anything(),
    );
  });
});

// As Prisma throws it when Postgres drops the connection mid-transaction (verified against a real
// server: PrismaClientKnownRequestError, code P1017, this message).
function prismaError(code: string, message = "Server has closed the connection.") {
  return new Prisma.PrismaClientKnownRequestError(message, { code, clientVersion: "test" });
}

describe("ExtractionService.process — database unavailable", () => {
  it("leaves the version to its lease, recording no failure, when the connection drops", async () => {
    const { service, repository } = setup();
    repository.markExtracted.mockRejectedValueOnce(prismaError("P1017"));

    expect(await service.process(VERSION_ID)).toBe("skipped");
    expect(repository.markFailed).not.toHaveBeenCalled();
    expect(repository.recordAttempt).not.toHaveBeenCalled();
  });

  it("still records a real database error as a failure", async () => {
    const { service, repository } = setup();
    repository.markExtracted.mockRejectedValueOnce(
      prismaError("P2002", "Unique constraint failed on the fields: (`version_id`,`field`)"),
    );

    expect(await service.process(VERSION_ID)).toBe("failed");
    expect(repository.markFailed).toHaveBeenCalled();
  });
});

describe("isDatabaseUnavailable", () => {
  it.each(["P1001", "P1002", "P1008", "P1017", "P2024"])("is true for %s", (code) => {
    expect(isDatabaseUnavailable(prismaError(code))).toBe(true);
  });

  it("is true when Prisma can't connect at all", () => {
    expect(
      isDatabaseUnavailable(
        new Prisma.PrismaClientInitializationError("Can't reach database server", "test"),
      ),
    ).toBe(true);
  });

  it.each(["P2002", "P2025", "P2028"])("is false for %s, a real failure", (code) => {
    expect(isDatabaseUnavailable(prismaError(code, "something else"))).toBe(false);
  });

  it("is false for errors that aren't Prisma's", () => {
    expect(isDatabaseUnavailable(new Error("Server has closed the connection."))).toBe(false);
    expect(isDatabaseUnavailable("P1017")).toBe(false);
  });
});
