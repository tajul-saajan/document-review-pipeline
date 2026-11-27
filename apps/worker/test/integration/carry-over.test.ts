import { type ReviewAction, type ReviewState, reviewState } from "@lomi/core";
import type { PrismaClient, VersionStatus } from "@lomi/db";
import { createTestPrisma, fixturePdf, resetDatabase } from "@lomi/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Extractor } from "../../src/extraction/llm.js";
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
  invoiceV2Answers,
  seedNextVersion,
  seedVersion,
  throwingExtractor,
  withAnswer,
} from "./helpers.js";

// Re-extraction and review carry-over (brief §3; docs/decisions.md "Carry-over rule"). Real
// fixture PDFs and parser, real Postgres; only the LLM is faked, with answers quoted from the
// real parsed text. Reviews are written the way the API writes them (append-only rows).

const MAX_ATTEMPTS = 3;
const LEASE_MS = 60_000;
const INVOICE_V1 = "invoice-001.pdf";
const INVOICE_V2 = "invoice-001.v2.pdf";

let prisma: PrismaClient;
let repository: ExtractionRepository;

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

function serviceWith(
  answers: Answer[] | Extractor,
  parse: (pdf: Uint8Array) => Promise<string> = parsePdf,
) {
  const extractor = Array.isArray(answers)
    ? cannedExtractor({ fields: answers }).extractor
    : answers;
  return new ExtractionService(prisma, repository, parse, extractor, {
    leaseMs: LEASE_MS,
    maxAttempts: MAX_ATTEMPTS,
  });
}

async function extract(versionId: string, answers: Answer[]): Promise<void> {
  expect(await serviceWith(answers).process(versionId)).toBe("extracted");
}

// Version 1 of the invoice, extracted. A version 2 upload is added by the test.
async function extractedInvoice(answers: Answer[] = invoiceAnswers()) {
  const v1 = await seedVersion(prisma, { pdfFile: INVOICE_V1 });
  await extract(v1, answers);
  const { documentId } = await getVersion(prisma, v1);
  return { documentId, v1 };
}

function valueOf(versionId: string, field: string) {
  return prisma.extractedValue.findUniqueOrThrow({
    where: { versionId_field: { versionId, field } },
  });
}

interface ReviewInput {
  action: ReviewAction;
  correctedValue?: string;
  correctedCurrency?: string;
  note?: string;
}

async function review(
  versionId: string,
  field: string,
  input: ReviewInput = { action: "approve" },
) {
  const { id: valueId } = await valueOf(versionId, field);
  return prisma.review.create({ data: { valueId, ...input } });
}

async function approveAll(versionId: string) {
  const values = await getValues(prisma, versionId);
  const reviews = await Promise.all(values.map(({ field }) => review(versionId, field)));
  return Object.fromEntries(reviews.map((r, i) => [values[i]!.field, r]));
}

// Every value of a version with its reviews, oldest first.
function valuesWithReviews(versionId: string) {
  return prisma.extractedValue.findMany({
    where: { versionId },
    orderBy: { field: "asc" },
    include: { reviews: { orderBy: { seq: "asc" } } },
  });
}

async function reviewsByField(versionId: string) {
  const values = await valuesWithReviews(versionId);
  return Object.fromEntries(values.map(({ field, reviews }) => [field, reviews]));
}

// What the reviewer sees per value: decided by the latest review, as the API decides it.
async function statesByField(versionId: string): Promise<Record<string, ReviewState>> {
  const values = await valuesWithReviews(versionId);
  return Object.fromEntries(
    values.map(({ field, reviews }) => [field, reviewState(reviews.at(-1) ?? null)]),
  );
}

// Same row change as the API's DocumentRepository.retryCurrentVersion.
async function retryAsTheApiDoes(versionId: string): Promise<void> {
  const { count } = await prisma.documentVersion.updateMany({
    where: { id: versionId, status: "failed" },
    data: {
      status: "queued",
      attempts: 0,
      lastError: null,
      leaseExpiresAt: null,
      claimToken: null,
    },
  });
  expect(count).toBe(1);
}

// Same row change as the API's DocumentRepository.createNextVersion makes to an earlier version.
async function supersede(versionId: string): Promise<void> {
  await prisma.documentVersion.updateMany({
    where: { id: versionId, status: { in: ["queued", "extracting"] } },
    data: { status: "superseded", claimToken: null, leaseExpiresAt: null },
  });
}

const UNCHANGED = ["invoice_number", "issue_date", "vendor_name"];

describe("uploading the revised invoice (the brief's check)", () => {
  async function reviewedV1ThenV2() {
    const { documentId, v1 } = await extractedInvoice();
    const v1Reviews = await approveAll(v1);
    const v1Before = await valuesWithReviews(v1);
    const v2 = await seedNextVersion(prisma, documentId, 2, { pdfFile: INVOICE_V2 });

    await extract(v2, invoiceV2Answers());

    return { v1, v2, v1Reviews, v1Before };
  }

  it("leaves exactly due_date and total_amount to re-review and carries the other three", async () => {
    const { v2 } = await reviewedV1ThenV2();

    expect(await statesByField(v2)).toEqual({
      due_date: "pending",
      total_amount: "pending",
      invoice_number: "carried_over",
      issue_date: "carried_over",
      vendor_name: "carried_over",
    });
    expect(await valueOf(v2, "due_date")).toMatchObject({ value: "2025-11-13", gapReason: null });
    expect(await valueOf(v2, "total_amount")).toMatchObject({
      value: "6126.45",
      currency: "USD",
      gapReason: null,
    });
  });

  it("points each carried review at the version 1 review it came from", async () => {
    const { v2, v1Reviews } = await reviewedV1ThenV2();

    const v2Reviews = await reviewsByField(v2);
    for (const field of UNCHANGED) {
      expect(v2Reviews[field]).toHaveLength(1);
      expect(v2Reviews[field]![0]).toMatchObject({
        action: "approve",
        carriedFromReviewId: v1Reviews[field]!.id,
      });
    }
    expect(v2Reviews.due_date).toEqual([]);
    expect(v2Reviews.total_amount).toEqual([]);
  });

  it("leaves version 1, its values and its reviews untouched", async () => {
    const { v1, v1Before } = await reviewedV1ThenV2();

    expect(await valuesWithReviews(v1)).toEqual(v1Before);
    expect((await getVersion(prisma, v1)).status).toBe("extracted");
  });
});

describe("what a carried review keeps", () => {
  it("carries a correction with its corrected value, currency and note", async () => {
    // The client re-sends the identical PDF: every value is unchanged.
    const { documentId, v1 } = await extractedInvoice();
    const correction = {
      action: "correct",
      correctedValue: "5320.29",
      correctedCurrency: "EUR",
      note: "Vendor invoices us in euros; the $ is a template error.",
    } as const;
    const original = await review(v1, "total_amount", correction);
    const v2 = await seedNextVersion(prisma, documentId, 2, { pdfFile: INVOICE_V1 });

    await extract(v2, invoiceAnswers());

    const [carried] = (await reviewsByField(v2)).total_amount!;
    expect(carried).toMatchObject({ ...correction, carriedFromReviewId: original.id });
    expect((await statesByField(v2)).total_amount).toBe("carried_over");
  });

  it("carries only the latest of several reviews on a value", async () => {
    const { documentId, v1 } = await extractedInvoice();
    await review(v1, "vendor_name", { action: "correct", correctedValue: "Meridian Supplies" });
    const latestVendor = await review(v1, "vendor_name", { action: "approve" });
    await review(v1, "invoice_number", { action: "approve" });
    const latestNumber = await review(v1, "invoice_number", {
      action: "correct",
      correctedValue: "INV-2025-0848",
      note: "Matches the PO",
    });
    const v2 = await seedNextVersion(prisma, documentId, 2, { pdfFile: INVOICE_V2 });

    await extract(v2, invoiceV2Answers());

    const v2Reviews = await reviewsByField(v2);
    expect(v2Reviews.vendor_name).toHaveLength(1);
    expect(v2Reviews.vendor_name![0]).toMatchObject({
      action: "approve",
      correctedValue: null,
      note: null,
      carriedFromReviewId: latestVendor.id,
    });
    expect(v2Reviews.invoice_number).toHaveLength(1);
    expect(v2Reviews.invoice_number![0]).toMatchObject({
      action: "correct",
      correctedValue: "INV-2025-0848",
      note: "Matches the PO",
      carriedFromReviewId: latestNumber.id,
    });
  });
});

describe("what does not carry", () => {
  it("leaves a value pending when its version 1 value was never reviewed", async () => {
    const { documentId, v1 } = await extractedInvoice();
    await review(v1, "invoice_number");
    const v2 = await seedNextVersion(prisma, documentId, 2, { pdfFile: INVOICE_V2 });

    await extract(v2, invoiceV2Answers());

    expect(await statesByField(v2)).toMatchObject({
      invoice_number: "carried_over",
      issue_date: "pending",
      vendor_name: "pending",
    });
  });

  it("does not carry a reviewed version 1 gap, even when version 2 finds the value", async () => {
    // v1: the LLM re-cased the vendor name, so it was stored as a gap; the reviewer filled it in.
    const { documentId, v1 } = await extractedInvoice(
      withAnswer(invoiceAnswers(), "vendor_name", {
        value: "Meridian Office Supplies LLC",
        source_text: "Meridian Office Supplies LLC",
        evidence: "Meridian Office Supplies LLC",
      }),
    );
    expect((await valueOf(v1, "vendor_name")).gapReason).toBe("evidence_not_in_text");
    await review(v1, "vendor_name", {
      action: "correct",
      correctedValue: "MERIDIAN OFFICE SUPPLIES LLC",
    });
    const v2 = await seedNextVersion(prisma, documentId, 2, { pdfFile: INVOICE_V2 });

    await extract(v2, invoiceV2Answers());

    expect((await valueOf(v2, "vendor_name")).value).toBe("MERIDIAN OFFICE SUPPLIES LLC");
    expect((await reviewsByField(v2)).vendor_name).toEqual([]);
  });

  it("does not carry a review onto a value that is a gap in version 2", async () => {
    const { documentId, v1 } = await extractedInvoice();
    await approveAll(v1);
    const v2 = await seedNextVersion(prisma, documentId, 2, { pdfFile: INVOICE_V2 });

    await extract(
      v2,
      invoiceV2Answers().filter(({ field }) => field !== "issue_date"),
    );

    expect((await valueOf(v2, "issue_date")).gapReason).toBe("not_returned");
    expect((await reviewsByField(v2)).issue_date).toEqual([]);
  });

  it("leaves a value pending when its old evidence is still in version 2 but the value read changed", async () => {
    const { documentId, v1 } = await extractedInvoice();
    await approveAll(v1);
    const v2 = await seedNextVersion(prisma, documentId, 2, { pdfFile: INVOICE_V2 });

    // "Issue Date: 2025-09-14" is still in v2, but this run attributes the due date to issue_date.
    await extract(
      v2,
      withAnswer(invoiceV2Answers(), "issue_date", {
        value: "2025-11-13",
        source_text: "2025-11-13",
        evidence: "Due Date: 2025-11-13",
      }),
    );

    expect(await valueOf(v2, "issue_date")).toMatchObject({ value: "2025-11-13", gapReason: null });
    expect((await statesByField(v2)).issue_date).toBe("pending");
  });
});

describe("which earlier version reviews are carried from", () => {
  it.each<VersionStatus>(["superseded", "failed"])(
    "skips a %s version 2 and carries version 1's reviews into version 3",
    async (status) => {
      const { documentId, v1 } = await extractedInvoice();
      const v1Reviews = await approveAll(v1);
      await seedNextVersion(prisma, documentId, 2, { pdfFile: INVOICE_V2, status });
      const v3 = await seedNextVersion(prisma, documentId, 3, { pdfFile: INVOICE_V2 });

      await extract(v3, invoiceV2Answers());

      const v3Reviews = await reviewsByField(v3);
      for (const field of UNCHANGED) {
        expect(v3Reviews[field]!.map((r) => r.carriedFromReviewId)).toEqual([v1Reviews[field]!.id]);
      }
      expect(v3Reviews.due_date).toEqual([]);
      expect(v3Reviews.total_amount).toEqual([]);
    },
  );

  it("carries from the latest extracted version, not from version 1", async () => {
    const { documentId, v1 } = await extractedInvoice();
    await approveAll(v1);
    // v2: the same PDF re-sent; everything carries, then the reviewer corrects the vendor on v2.
    const v2 = await seedNextVersion(prisma, documentId, 2, { pdfFile: INVOICE_V1 });
    await extract(v2, invoiceAnswers());
    const v2Correction = await review(v2, "vendor_name", {
      action: "correct",
      correctedValue: "Meridian Office Supplies, LLC",
    });
    const v2Latest = await reviewsByField(v2);
    const v3 = await seedNextVersion(prisma, documentId, 3, { pdfFile: INVOICE_V2 });

    await extract(v3, invoiceV2Answers());

    const v3Reviews = await reviewsByField(v3);
    expect(v3Reviews.vendor_name).toHaveLength(1);
    expect(v3Reviews.vendor_name![0]).toMatchObject({
      action: "correct",
      correctedValue: "Meridian Office Supplies, LLC",
      carriedFromReviewId: v2Correction.id,
    });
    expect(v3Reviews.invoice_number!.map((r) => r.carriedFromReviewId)).toEqual([
      v2Latest.invoice_number!.at(-1)!.id,
    ]);
  });

  it.each<VersionStatus>(["superseded", "failed"])(
    "carries nothing when the only earlier version is %s",
    async (status) => {
      const v1 = await seedVersion(prisma, { pdfFile: INVOICE_V1, status });
      const { documentId } = await getVersion(prisma, v1);
      const v2 = await seedNextVersion(prisma, documentId, 2, { pdfFile: INVOICE_V2 });

      await extract(v2, invoiceV2Answers());

      expect(Object.values(await statesByField(v2))).toEqual(Array(5).fill("pending"));
    },
  );
});

describe("extracting version 2 more than once", () => {
  async function reviewedV1WithQueuedV2() {
    const { documentId, v1 } = await extractedInvoice();
    await approveAll(v1);
    const v2 = await seedNextVersion(prisma, documentId, 2, { pdfFile: INVOICE_V2 });
    const v2Text = await parsePdf(fixturePdf(INVOICE_V2));
    return { v1, v2, v2Text };
  }

  async function expectOneCarriedSet(v2: string): Promise<void> {
    const values = await valuesWithReviews(v2);
    expect(values.map(({ field }) => field)).toEqual([
      "due_date",
      "invoice_number",
      "issue_date",
      "total_amount",
      "vendor_name",
    ]);
    expect(values.map(({ reviews }) => reviews.length)).toEqual([0, 1, 1, 0, 1]);
    expect(await prisma.review.count({ where: { value: { versionId: v2 } } })).toBe(3);
  }

  it("skips a second run after success and adds no values or reviews", async () => {
    const { v2 } = await reviewedV1WithQueuedV2();
    await extract(v2, invoiceV2Answers());

    expect(await serviceWith(invoiceV2Answers()).process(v2)).toBe("skipped");

    await expectOneCarriedSet(v2);
  });

  it("stores one set of values and carried reviews when two runs race", async () => {
    const { v2, v2Text } = await reviewedV1WithQueuedV2();
    const first = blockingParser();
    const second = blockingParser();

    const runs = Promise.all([
      serviceWith(invoiceV2Answers(), first.parse).process(v2),
      serviceWith(invoiceV2Answers(), second.parse).process(v2),
    ]);
    await Promise.race([first.started, second.started]);
    first.succeed(v2Text);
    second.succeed(v2Text);

    expect((await runs).sort()).toEqual(["extracted", "skipped"]);
    await expectOneCarriedSet(v2);
  });

  describe("a run fenced out by a reclaim", () => {
    async function reclaimedFromStaleRun() {
      const { v2, v2Text } = await reviewedV1WithQueuedV2();
      const stale = blockingParser();
      const staleRun = serviceWith(invoiceV2Answers(), stale.parse).process(v2);
      await stale.started;
      await expireLease(prisma, v2);
      const current = blockingParser();
      const currentRun = serviceWith(invoiceV2Answers(), current.parse).process(v2);
      await current.started;
      return { v2, v2Text, stale, staleRun, current, currentRun };
    }

    it("writes no values or carried reviews while the reclaiming run is in flight", async () => {
      const { v2, v2Text, stale, staleRun, current, currentRun } = await reclaimedFromStaleRun();

      stale.succeed(v2Text);

      expect(await staleRun).toBe("skipped");
      expect(await getValues(prisma, v2)).toEqual([]);
      current.succeed(v2Text);
      expect(await currentRun).toBe("extracted");
      await expectOneCarriedSet(v2);
    });

    it("adds no values or carried reviews after the reclaiming run stored its own", async () => {
      const { v2, v2Text, stale, staleRun, current, currentRun } = await reclaimedFromStaleRun();
      current.succeed(v2Text);
      expect(await currentRun).toBe("extracted");

      stale.succeed(v2Text);

      expect(await staleRun).toBe("skipped");
      await expectOneCarriedSet(v2);
    });
  });

  it("writes no carried reviews for a version superseded while its run was in flight", async () => {
    const { v1, v2, v2Text } = await reviewedV1WithQueuedV2();
    const v1Before = await valuesWithReviews(v1);
    const parser = blockingParser();
    const run = serviceWith(invoiceV2Answers(), parser.parse).process(v2);
    await parser.started;

    await supersede(v2);
    parser.succeed(v2Text);

    expect(await run).toBe("skipped");
    expect(await getValues(prisma, v2)).toEqual([]);
    expect(await valuesWithReviews(v1)).toEqual(v1Before);
  });
});

describe("retrying a failed version", () => {
  it("stores exactly one set of values after failed, retried, extracted", async () => {
    const v1 = await seedVersion(prisma, { pdfFile: INVOICE_V1 });
    expect(await serviceWith(throwingExtractor(new Error("LLM overloaded"))).process(v1)).toBe(
      "failed",
    );
    await retryAsTheApiDoes(v1);

    await extract(v1, invoiceAnswers());

    const values = await getValues(prisma, v1);
    expect(values.map(({ field }) => field)).toEqual([
      "due_date",
      "invoice_number",
      "issue_date",
      "total_amount",
      "vendor_name",
    ]);
    expect(values.every(({ gapReason }) => gapReason === null)).toBe(true);
    expect((await getAttempts(prisma, v1)).map(({ outcome }) => outcome).sort()).toEqual([
      "failed",
      "succeeded",
    ]);
  });

  it("carries reviews exactly once into a version 2 that failed and was retried", async () => {
    const { documentId, v1 } = await extractedInvoice();
    const v1Reviews = await approveAll(v1);
    const v2 = await seedNextVersion(prisma, documentId, 2, { pdfFile: INVOICE_V2 });
    expect(await serviceWith(throwingExtractor(new Error("socket hang up"))).process(v2)).toBe(
      "failed",
    );
    await retryAsTheApiDoes(v2);

    await extract(v2, invoiceV2Answers());

    const v2Reviews = await reviewsByField(v2);
    for (const field of UNCHANGED) {
      expect(v2Reviews[field]!.map((r) => r.carriedFromReviewId)).toEqual([v1Reviews[field]!.id]);
    }
    expect(await prisma.review.count({ where: { value: { versionId: v2 } } })).toBe(3);
  });

  it("does not let a run from before the failure write after the retry succeeds", async () => {
    const v1 = await seedVersion(prisma, { pdfFile: INVOICE_V1 });
    const text = await parsePdf(fixturePdf(INVOICE_V1));
    // A: claims, then goes silent past its lease. B: reclaims and fails. The user retries; C extracts.
    const stale = blockingParser();
    const staleRun = serviceWith(
      cannedExtractor({ fields: invoiceAnswers() }, { model: "stale-run" }).extractor,
      stale.parse,
    ).process(v1);
    await stale.started;
    await expireLease(prisma, v1);
    expect(await serviceWith(throwingExtractor(new Error("LLM overloaded"))).process(v1)).toBe(
      "failed",
    );
    await retryAsTheApiDoes(v1);
    await extract(v1, invoiceAnswers());
    const stored = await getValues(prisma, v1);

    stale.succeed(text);

    expect(await staleRun).toBe("skipped");
    expect(await getValues(prisma, v1)).toEqual(stored);
    expect((await getAttempts(prisma, v1)).map(({ model }) => model)).not.toContain("stale-run");
  });
});
