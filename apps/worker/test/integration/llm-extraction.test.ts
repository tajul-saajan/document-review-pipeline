import { randomUUID } from "node:crypto";
import { FIELDS } from "@lomi/core";
import type { PrismaClient } from "@lomi/db";
import { createTestPrisma, fixturePdf, resetDatabase } from "@lomi/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type Extractor, ExtractionError, MissingKeyExtractor } from "../../src/extraction/llm.js";
import { parsePdf } from "../../src/extraction/pdf.js";
import { ExtractionRepository } from "../../src/extraction/repository.js";
import { ExtractionService } from "../../src/extraction/service.js";
import {
  type Answer,
  blockingParser,
  cannedExtractor,
  expireLease,
  getAttempts,
  getValues,
  getVersion,
  invoiceAnswers,
  leaseAnswers,
  marketReportAnswers,
  seedVersion,
  throwingExtractor,
  withAnswer,
} from "./helpers.js";

// The LLM step end to end against Postgres: real fixture PDFs, real parser, real core
// verification; only the LLM is faked, with answers quoted from the real parsed text.

const MAX_ATTEMPTS = 3;
const LEASE_MS = 60_000;

let prisma: PrismaClient;
let repository: ExtractionRepository;

function serviceWith(extractor: Extractor, parse: (pdf: Uint8Array) => Promise<string> = parsePdf) {
  return new ExtractionService(prisma, repository, parse, extractor, {
    leaseMs: LEASE_MS,
    maxAttempts: MAX_ATTEMPTS,
  });
}

const fields = (answers: Answer[]) => ({ fields: answers });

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

describe("a successful extraction", () => {
  it("stores one row per expected field, each kept value quoting the version's own text", async () => {
    const versionId = await seedVersion(prisma, { pdfFile: "invoice-001.pdf" });
    const { extractor } = cannedExtractor(fields(invoiceAnswers()));

    expect(await serviceWith(extractor).process(versionId)).toBe("extracted");

    const { parsedText } = await getVersion(prisma, versionId);
    const values = await getValues(prisma, versionId);
    expect(values.map(({ field }) => field).sort()).toEqual(
      FIELDS.invoice.map(({ field }) => field).sort(),
    );
    for (const value of values) {
      expect(value.gapReason).toBeNull();
      expect(parsedText!.slice(value.evidenceStart!, value.evidenceEnd!)).toBe(value.evidence);
    }
    expect(values.find(({ field }) => field === "total_amount")).toMatchObject({
      value: "5230.29",
      sourceText: "$5,230.29",
      currency: "USD",
      evidence: "Total Due: $5,230.29",
    });
    expect(values.find(({ field }) => field === "due_date")).toMatchObject({
      value: "2025-10-14",
      sourceText: "2025-10-14",
      currency: null,
    });
  });

  it("records the model, prompt and raw response on a succeeded attempt", async () => {
    const versionId = await seedVersion(prisma, { pdfFile: "invoice-001.pdf" });
    const { extractor, returned } = cannedExtractor(fields(invoiceAnswers()));

    await serviceWith(extractor).process(versionId);

    const attempts = await getAttempts(prisma, versionId);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({
      outcome: "succeeded",
      model: returned[0]!.model,
      prompt: returned[0]!.prompt,
      rawResponse: returned[0]!.rawResponse,
    });
  });

  it("keeps evidence quoted across a line break, with offsets into the original text", async () => {
    const versionId = await seedVersion(prisma, {
      type: "lease",
      pdfFile: "lease-excerpt-001.pdf",
    });
    const { extractor } = cannedExtractor(fields(leaseAnswers()));

    await serviceWith(extractor).process(versionId);

    const { parsedText } = await getVersion(prisma, versionId);
    const values = await getValues(prisma, versionId);
    expect(values.filter(({ gapReason }) => gapReason !== null)).toEqual([]);
    for (const value of values) {
      expect(parsedText!.slice(value.evidenceStart!, value.evidenceEnd!)).toBe(value.evidence);
    }
    const rent = values.find(({ field }) => field === "monthly_rent")!;
    expect(rent).toMatchObject({ value: "2350.00", sourceText: "$2,350.00", currency: "USD" });
    expect(rent.evidence).toContain("\n");
    expect(values.find(({ field }) => field === "lease_start")).toMatchObject({
      value: "2025-03-01",
      sourceText: "March 1, 2025",
    });
  });

  it("stores a field the LLM could not find as a gap with its reason", async () => {
    const versionId = await seedVersion(prisma, {
      type: "market_report",
      pdfFile: "market-report-excerpt-001.pdf",
    });
    const { extractor } = cannedExtractor(fields(marketReportAnswers()));

    expect(await serviceWith(extractor).process(versionId)).toBe("extracted");

    const values = await getValues(prisma, versionId);
    expect(values).toHaveLength(FIELDS.market_report.length);
    expect(values.find(({ field }) => field === "median_household_income")).toMatchObject({
      value: null,
      sourceText: null,
      currency: null,
      evidence: null,
      evidenceStart: null,
      evidenceEnd: null,
      gapReason: "not_found",
      gapDetail: "The report does not state a median household income.",
    });
    expect(values.filter(({ gapReason }) => gapReason !== null)).toHaveLength(1);
  });
});

describe("a value whose evidence does not hold up", () => {
  // Each case plants one bad answer in an otherwise correct invoice extraction.
  it.each([
    {
      name: "a quote that is not verbatim (re-cased vendor name)",
      field: "vendor_name",
      patch: {
        value: "Meridian Office Supplies LLC",
        source_text: "Meridian Office Supplies LLC",
        evidence: "Meridian Office Supplies LLC",
      },
      reason: "evidence_not_in_text",
    },
    {
      name: "an invented quote",
      field: "invoice_number",
      patch: { evidence: "Invoice No. INV-2025-0847" },
      reason: "evidence_not_in_text",
    },
    {
      name: "a value contradicting its own real quote",
      field: "due_date",
      patch: { value: "2025-11-13" },
      reason: "value_not_in_evidence",
    },
    {
      name: "a real quote that does not contain the value",
      field: "total_amount",
      patch: { value: "4815.00", source_text: "$4,815.00" },
      reason: "value_not_in_evidence",
    },
    {
      name: "a money value without a currency",
      field: "total_amount",
      patch: { currency: null },
      reason: "currency_not_in_evidence",
    },
    {
      name: "a money value whose currency the quote does not state",
      field: "total_amount",
      patch: { currency: "EUR" },
      reason: "currency_not_in_evidence",
    },
  ])("stores $name as a gap and keeps the other fields", async ({ field, patch, reason }) => {
    const versionId = await seedVersion(prisma, { pdfFile: "invoice-001.pdf" });
    const { extractor } = cannedExtractor(fields(withAnswer(invoiceAnswers(), field, patch)));

    expect(await serviceWith(extractor).process(versionId)).toBe("extracted");

    expect((await getVersion(prisma, versionId)).status).toBe("extracted");
    const values = await getValues(prisma, versionId);
    const gap = values.find((value) => value.field === field)!;
    expect(gap).toMatchObject({
      value: null,
      sourceText: null,
      currency: null,
      evidence: null,
      evidenceStart: null,
      evidenceEnd: null,
      gapReason: reason,
    });
    expect(gap.gapDetail).toBeTruthy();
    expect(values.filter((value) => value.field !== field).every((v) => v.value !== null)).toBe(
      true,
    );
  });

  it("stores a field the LLM did not return as a gap", async () => {
    const versionId = await seedVersion(prisma, { pdfFile: "invoice-001.pdf" });
    const answers = invoiceAnswers().filter(({ field }) => field !== "issue_date");
    const { extractor } = cannedExtractor(fields(answers));

    await serviceWith(extractor).process(versionId);

    const values = await getValues(prisma, versionId);
    expect(values).toHaveLength(FIELDS.invoice.length);
    expect(values.find(({ field }) => field === "issue_date")).toMatchObject({
      value: null,
      gapReason: "not_returned",
    });
  });
});

describe("a failed extraction", () => {
  it("fails on output that does not match the schema, keeping prompt, raw response and parsed text", async () => {
    const versionId = await seedVersion(prisma, { pdfFile: "invoice-001.pdf" });
    // A field name outside the invoice's set, as a model drifting from the schema might return.
    const malformed = fields([
      ...invoiceAnswers(),
      { ...invoiceAnswers()[0]!, field: "purchase_order" },
    ]);
    const { extractor, returned } = cannedExtractor(malformed);

    expect(await serviceWith(extractor).process(versionId)).toBe("failed");

    const version = await getVersion(prisma, versionId);
    expect(version.status).toBe("failed");
    expect(version.lastError).toBeTruthy();
    expect(version.parsedText).toContain("Invoice Number: INV-2025-0847");
    expect(await getValues(prisma, versionId)).toHaveLength(0);
    const attempts = await getAttempts(prisma, versionId);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({
      outcome: "failed",
      error: version.lastError,
      model: returned[0]!.model,
      prompt: returned[0]!.prompt,
      rawResponse: returned[0]!.rawResponse,
    });
  });

  it("fails on a refusal, keeping the extractor's debug data on the attempt", async () => {
    const versionId = await seedVersion(prisma, { pdfFile: "invoice-001.pdf" });
    const debug = {
      model: "claude-test",
      prompt: "SYSTEM: ... USER: ...",
      rawResponse: { stop_reason: "refusal", content: [] },
    };
    const extractor = throwingExtractor(
      new ExtractionError("The model declined to extract this document.", debug),
    );

    expect(await serviceWith(extractor).process(versionId)).toBe("failed");

    const version = await getVersion(prisma, versionId);
    expect(version.status).toBe("failed");
    expect(version.lastError).toBe("The model declined to extract this document.");
    expect(version.parsedText).toContain("MERIDIAN OFFICE SUPPLIES LLC");
    expect(await getValues(prisma, versionId)).toHaveLength(0);
    const attempts = await getAttempts(prisma, versionId);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({ outcome: "failed", ...debug });
  });

  it("fails on an API error, keeping the prompt that was sent", async () => {
    const versionId = await seedVersion(prisma, { pdfFile: "invoice-001.pdf" });
    const extractor = throwingExtractor(
      new ExtractionError("LLM request failed: 529 overloaded_error", {
        model: "claude-test",
        prompt: "SYSTEM: ... USER: ...",
      }),
    );

    expect(await serviceWith(extractor).process(versionId)).toBe("failed");

    const [attempt] = await getAttempts(prisma, versionId);
    expect(attempt).toMatchObject({
      outcome: "failed",
      error: "LLM request failed: 529 overloaded_error",
      model: "claude-test",
      prompt: "SYSTEM: ... USER: ...",
      rawResponse: null,
    });
  });

  it("fails visibly with a clear reason when no API key is configured", async () => {
    const versionId = await seedVersion(prisma, { pdfFile: "invoice-001.pdf" });

    expect(await serviceWith(new MissingKeyExtractor()).process(versionId)).toBe("failed");

    const version = await getVersion(prisma, versionId);
    expect(version.status).toBe("failed");
    expect(version.lastError).toContain("ANTHROPIC_API_KEY");
    expect(version.leaseExpiresAt).toBeNull();
    expect(await getValues(prisma, versionId)).toHaveLength(0);
    expect((await getAttempts(prisma, versionId)).map(({ outcome }) => outcome)).toEqual([
      "failed",
    ]);
  });
});

describe("extracting the same version twice", () => {
  it("does not store a second set of values when an extracted version is run again", async () => {
    const versionId = await seedVersion(prisma, { pdfFile: "invoice-001.pdf" });
    await serviceWith(cannedExtractor(fields(invoiceAnswers())).extractor).process(versionId);

    const second = cannedExtractor(fields(invoiceAnswers()), { model: "second-run" });
    expect(await serviceWith(second.extractor).process(versionId)).toBe("skipped");

    expect(await getValues(prisma, versionId)).toHaveLength(FIELDS.invoice.length);
    expect((await getAttempts(prisma, versionId)).map(({ outcome }) => outcome)).toEqual([
      "succeeded",
    ]);
  });

  it("stores exactly one set of values when two runs start at the same time", async () => {
    const versionId = await seedVersion(prisma, { pdfFile: "invoice-001.pdf" });
    const text = await parsePdf(fixturePdf("invoice-001.pdf"));
    const first = blockingParser();
    const second = blockingParser();
    const extractor = cannedExtractor(fields(invoiceAnswers())).extractor;

    const runs = Promise.all([
      serviceWith(extractor, first.parse).process(versionId),
      serviceWith(extractor, second.parse).process(versionId),
    ]);
    await Promise.race([first.started, second.started]);
    first.succeed(text);
    second.succeed(text);

    expect((await runs).sort()).toEqual(["extracted", "skipped"]);
    expect(await getValues(prisma, versionId)).toHaveLength(FIELDS.invoice.length);
    expect(await getAttempts(prisma, versionId)).toHaveLength(1);
  });

  describe("a run fenced out by a reclaim", () => {
    async function reclaimedFromStaleRun() {
      const versionId = await seedVersion(prisma, { pdfFile: "invoice-001.pdf" });
      const text = await parsePdf(fixturePdf("invoice-001.pdf"));
      const stale = blockingParser();
      const staleRun = serviceWith(
        cannedExtractor(fields(invoiceAnswers()), { model: "stale-run" }).extractor,
        stale.parse,
      ).process(versionId);
      await stale.started;
      await expireLease(prisma, versionId);

      const current = blockingParser();
      const currentRun = serviceWith(
        cannedExtractor(fields(invoiceAnswers()), { model: "current-run" }).extractor,
        current.parse,
      ).process(versionId);
      await current.started;
      return { versionId, text, stale, staleRun, current, currentRun };
    }

    it("inserts no values while the reclaiming run is still in flight", async () => {
      const { versionId, text, stale, staleRun, current, currentRun } =
        await reclaimedFromStaleRun();

      stale.succeed(text);

      expect(await staleRun).toBe("skipped");
      expect(await getValues(prisma, versionId)).toHaveLength(0);
      current.succeed(text);
      expect(await currentRun).toBe("extracted");
      expect(await getValues(prisma, versionId)).toHaveLength(FIELDS.invoice.length);
    });

    it("adds no values after the reclaiming run has stored its own", async () => {
      const { versionId, text, stale, staleRun, current, currentRun } =
        await reclaimedFromStaleRun();
      current.succeed(text);
      expect(await currentRun).toBe("extracted");

      stale.succeed(text);

      expect(await staleRun).toBe("skipped");
      expect(await getValues(prisma, versionId)).toHaveLength(FIELDS.invoice.length);
      const attempts = await getAttempts(prisma, versionId);
      expect(attempts.map(({ model }) => model)).toEqual(["current-run"]);
    });
  });
});

describe("ExtractionRepository.createValues", () => {
  it("rejects a second set of values for the same version rather than merging them", async () => {
    const versionId = await seedVersion(prisma, { pdfFile: "invoice-001.pdf" });
    // Each run generates its own value ids, so the second set differs in id: what must reject it
    // is the one-value-per-field-per-version rule, not a primary key clash.
    const value = () => ({
      id: randomUUID(),
      field: "invoice_number",
      fieldType: "string" as const,
      value: null,
      sourceText: null,
      currency: null,
      evidence: null,
      evidenceStart: null,
      evidenceEnd: null,
      gapReason: "not_found" as const,
      gapDetail: "Not found in the document.",
    });
    const first = value();
    await repository.createValues(versionId, [first]);

    await expect(repository.createValues(versionId, [value()])).rejects.toThrow();
    const values = await getValues(prisma, versionId);
    expect(values.map(({ id }) => id)).toEqual([first.id]);
  });
});
