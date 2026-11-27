import { randomUUID } from "node:crypto";
import type { DocumentDetailDto, ReviewResultDto, ValueDto } from "@lomi/contracts";
import type { PrismaClient, VersionStatus } from "@lomi/db";
import { createTestPrisma, fixturePdf, resetDatabase, waitFor } from "@lomi/testing";
import type { Express } from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp, parsedFixture, seedDocument } from "./helpers.js";

// POST /values/:id/review against real Postgres. Brief: "approve a value as-is, or correct it …
// pick one model and keep the API and UI consistent"; "Corrections need a value and optionally a
// note"; gaps are reviewable and never hidden; "Nothing from the old version is deleted … earlier
// versions and their reviews remain queryable". Decided (docs/decisions.md, "Correction model"):
// annotation — the extracted value is never overwritten; reviews are append-only and the latest
// written one is in force. Corrections use the field type's canonical form; money carries an
// ISO 4217 currency. Only values of the document's current, extracted version are reviewable;
// a review racing a new-version upload never lands on the version the upload replaced.

const INVOICE_V1 = parsedFixture("invoice-001");
const INVOICE_V2 = parsedFixture("invoice-001.v2");
const LEASE = parsedFixture("lease-excerpt-001");
const REPORT = parsedFixture("market-report-excerpt-001");

interface FieldSeed {
  field: string;
  fieldType: string;
  value: string | null;
  sourceText: string | null;
  currency?: string;
  evidence: string | null;
  gapReason?: string;
  gapDetail?: string;
}

const INVOICE_NUMBER: FieldSeed = {
  field: "invoice_number",
  fieldType: "string",
  value: "INV-2025-0847",
  sourceText: "INV-2025-0847",
  evidence: "Invoice Number: INV-2025-0847",
};
const DUE_DATE: FieldSeed = {
  field: "due_date",
  fieldType: "date",
  value: "2025-10-14",
  sourceText: "2025-10-14",
  evidence: "Due Date: 2025-10-14",
};
const TOTAL_AMOUNT: FieldSeed = {
  field: "total_amount",
  fieldType: "money",
  value: "5230.29",
  sourceText: "$5,230.29",
  currency: "USD",
  evidence: "Total Due: $5,230.29",
};
// Fixture trap: the LLM re-cased the vendor, the verbatim check failed, so it is a gap.
const VENDOR_NAME_GAP: FieldSeed = {
  field: "vendor_name",
  fieldType: "string",
  value: null,
  sourceText: null,
  evidence: null,
  gapReason: "evidence_not_in_text",
  gapDetail: 'Quoted evidence "Meridian Office Supplies LLC" does not appear in the text',
};
// Evidence spans the PDF line break (docs/fixtures.md).
const TERM_MONTHS: FieldSeed = {
  field: "term_months",
  fieldType: "number",
  value: "24",
  sourceText: "twenty-four (24)",
  evidence: "twenty-four (24)\nmonths",
};
const VACANCY_RATE: FieldSeed = {
  field: "vacancy_rate",
  fieldType: "percent",
  value: "4.2",
  sourceText: "4.2%",
  evidence: "The overall vacancy rate declined to 4.2%",
};
// Fixture trap: the market report does not state a median household income.
const MEDIAN_INCOME_GAP: FieldSeed = {
  field: "median_household_income",
  fieldType: "money",
  value: null,
  sourceText: null,
  evidence: null,
  gapReason: "not_found",
  gapDetail: "The report does not state a median household income",
};

let prisma: PrismaClient;
let app: Express;

beforeAll(() => {
  prisma = createTestPrisma();
  app = buildApp(prisma);
});

afterAll(async () => {
  await prisma.$disconnect();
});

beforeEach(async () => {
  await resetDatabase(prisma);
});

// --- builders ---------------------------------------------------------------------------------

interface Seeded {
  documentId: string;
  // Value ids by field.
  ids: Record<string, string>;
}

async function versionIdOf(documentId: string, versionNo: number): Promise<string> {
  const version = await prisma.documentVersion.findUniqueOrThrow({
    where: { documentId_versionNo: { documentId, versionNo } },
  });
  return version.id;
}

// Stores values as the worker would after validation; returns value ids by field.
async function seedValues(
  documentId: string,
  versionNo: number,
  text: string,
  fields: FieldSeed[],
): Promise<Record<string, string>> {
  const versionId = await versionIdOf(documentId, versionNo);
  const ids: Record<string, string> = {};
  for (const seed of fields) {
    const start = seed.evidence === null ? -1 : text.indexOf(seed.evidence);
    if (seed.evidence !== null && start < 0) {
      throw new Error(`test setup: "${seed.evidence}" not in text`);
    }
    const row = await prisma.extractedValue.create({
      data: {
        versionId,
        field: seed.field,
        fieldType: seed.fieldType,
        value: seed.value,
        sourceText: seed.sourceText,
        currency: seed.currency ?? null,
        evidence: seed.evidence,
        evidenceStart: seed.evidence === null ? null : start,
        evidenceEnd: seed.evidence === null ? null : start + seed.evidence.length,
        gapReason: seed.gapReason ?? null,
        gapDetail: seed.gapDetail ?? null,
      },
    });
    ids[seed.field] = row.id;
  }
  return ids;
}

// A document whose only version is extracted with the given values.
async function extracted(type: string, text: string, fields: FieldSeed[]): Promise<Seeded> {
  const documentId = await seedDocument(prisma, {
    type,
    versions: [{ versionNo: 1, status: "extracted", parsedText: text }],
  });
  return { documentId, ids: await seedValues(documentId, 1, text, fields) };
}

function extractedInvoice(fields = [INVOICE_NUMBER, DUE_DATE, TOTAL_AMOUNT, VENDOR_NAME_GAP]) {
  return extracted("invoice", INVOICE_V1, fields);
}

function review(valueId: string, body: unknown) {
  return request(app)
    .post(`/values/${valueId}/review`)
    .send(body as object);
}

function uploadVersion(documentId: string) {
  return request(app)
    .post(`/documents/${documentId}/versions`)
    .attach("file", Buffer.from(fixturePdf("invoice-001.v2.pdf")), {
      filename: "invoice-001.v2.pdf",
      contentType: "application/pdf",
    });
}

function valueRow(valueId: string) {
  return prisma.extractedValue.findUniqueOrThrow({ where: { id: valueId } });
}

function reviewCount(valueId?: string) {
  return prisma.review.count({ where: valueId ? { valueId } : {} });
}

async function detailValue(documentId: string, field: string, query = ""): Promise<ValueDto> {
  const res = await request(app).get(`/documents/${documentId}${query}`);
  expect(res.status).toBe(200);
  const value = (res.body as DocumentDetailDto).values.find((v) => v.field === field);
  if (!value) throw new Error(`no value for ${field}`);
  return value;
}

// --- approve ----------------------------------------------------------------------------------

describe("POST /values/:id/review — approve", () => {
  it("returns 201 with the value id, state approved and the review", async () => {
    const { ids } = await extractedInvoice();

    const res = await review(ids.invoice_number!, { action: "approve", note: "matches PDF" });

    expect(res.status).toBe(201);
    expect(res.body).toStrictEqual({
      valueId: ids.invoice_number,
      reviewState: "approved",
      review: {
        action: "approve",
        correctedValue: null,
        correctedCurrency: null,
        note: "matches PDF",
        createdAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
        carriedOver: false,
      },
    } satisfies Record<keyof ReviewResultDto, unknown>);
  });

  it("stores exactly one review row and leaves the extracted value untouched", async () => {
    const { ids } = await extractedInvoice();
    const before = await valueRow(ids.total_amount!);

    await review(ids.total_amount!, { action: "approve" });

    expect(await reviewCount(ids.total_amount)).toBe(1);
    expect(await valueRow(ids.total_amount!)).toStrictEqual(before);
  });

  it("is shown as approved by GET /documents/:id, other values stay pending", async () => {
    const { documentId, ids } = await extractedInvoice();

    await review(ids.due_date!, { action: "approve" });

    expect(await detailValue(documentId, "due_date")).toMatchObject({
      value: "2025-10-14",
      reviewState: "approved",
      review: { action: "approve", correctedValue: null, note: null, carriedOver: false },
    });
    expect((await detailValue(documentId, "invoice_number")).reviewState).toBe("pending");
  });

  it("stores the note trimmed", async () => {
    const { documentId, ids } = await extractedInvoice();

    const res = await review(ids.invoice_number!, { action: "approve", note: "  checked  " });

    expect(res.body.review.note).toBe("checked");
    expect((await detailValue(documentId, "invoice_number")).review?.note).toBe("checked");
  });

  it.each(["", "   "])("treats a blank note %j as no note", async (note) => {
    const { ids } = await extractedInvoice();

    const res = await review(ids.invoice_number!, { action: "approve", note });

    expect(res.status).toBe(201);
    expect(res.body.review.note).toBeNull();
  });

  it("accepts a note of exactly 1000 characters", async () => {
    const { ids } = await extractedInvoice();

    const res = await review(ids.invoice_number!, { action: "approve", note: "x".repeat(1000) });

    expect(res.status).toBe(201);
    expect(res.body.review.note).toHaveLength(1000);
  });
});

// --- correct ----------------------------------------------------------------------------------

describe("POST /values/:id/review — correct", () => {
  it.each([
    {
      type: "string",
      seed: () => extractedInvoice(),
      field: "invoice_number",
      extracted: "INV-2025-0847",
      body: { correctedValue: "INV-2025-0848" },
    },
    {
      type: "date",
      seed: () => extractedInvoice(),
      field: "due_date",
      extracted: "2025-10-14",
      body: { correctedValue: "2025-10-15" },
    },
    {
      type: "money",
      seed: () => extractedInvoice(),
      field: "total_amount",
      extracted: "5230.29",
      body: { correctedValue: "5230.30", correctedCurrency: "EUR" },
    },
    {
      type: "number",
      seed: () => extracted("lease", LEASE, [TERM_MONTHS]),
      field: "term_months",
      extracted: "24",
      body: { correctedValue: "36" },
    },
    {
      type: "percent",
      seed: () => extracted("market_report", REPORT, [VACANCY_RATE]),
      field: "vacancy_rate",
      extracted: "4.2",
      body: { correctedValue: "4.25" },
    },
  ])(
    "corrects a $type value: 201 corrected, correction stored beside the unchanged value",
    async ({ seed, field, extracted: extractedValue, body }) => {
      const { documentId, ids } = await seed();
      const before = await valueRow(ids[field]!);

      const res = await review(ids[field]!, { action: "correct", ...body, note: "per PDF p.1" });

      const expectedReview = {
        action: "correct",
        correctedValue: body.correctedValue,
        correctedCurrency: body.correctedCurrency ?? null,
        note: "per PDF p.1",
        carriedOver: false,
      };
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({
        valueId: ids[field],
        reviewState: "corrected",
        review: expectedReview,
      });
      expect(await valueRow(ids[field]!)).toStrictEqual(before);
      expect(await detailValue(documentId, field)).toMatchObject({
        value: extractedValue,
        reviewState: "corrected",
        review: expectedReview,
      });
    },
  );

  it("keeps the extracted money currency unchanged when the correction names another", async () => {
    const { documentId, ids } = await extractedInvoice();

    await review(ids.total_amount!, {
      action: "correct",
      correctedValue: "5230.29",
      correctedCurrency: "CAD",
    });

    expect(await detailValue(documentId, "total_amount")).toMatchObject({
      value: "5230.29",
      sourceText: "$5,230.29",
      currency: "USD",
      review: { correctedValue: "5230.29", correctedCurrency: "CAD" },
    });
  });

  it("stores a corrected string trimmed", async () => {
    const { ids } = await extractedInvoice();

    const res = await review(ids.invoice_number!, {
      action: "correct",
      correctedValue: "  INV-2025-0848  ",
    });

    expect(res.status).toBe(201);
    expect(res.body.review.correctedValue).toBe("INV-2025-0848");
  });

  it("accepts a correction without a note", async () => {
    const { ids } = await extractedInvoice();

    const res = await review(ids.due_date!, { action: "correct", correctedValue: "2025-10-15" });

    expect(res.status).toBe(201);
    expect(res.body.review.note).toBeNull();
  });
});

// --- re-review --------------------------------------------------------------------------------

describe("POST /values/:id/review — re-review (append-only, latest wins)", () => {
  it("a correction after an approval is in force; both reviews are kept", async () => {
    const { documentId, ids } = await extractedInvoice();

    await review(ids.due_date!, { action: "approve" });
    const res = await review(ids.due_date!, { action: "correct", correctedValue: "2025-10-15" });

    expect(res.body.reviewState).toBe("corrected");
    expect(await reviewCount(ids.due_date)).toBe(2);
    expect(await detailValue(documentId, "due_date")).toMatchObject({
      value: "2025-10-14",
      reviewState: "corrected",
      review: { action: "correct", correctedValue: "2025-10-15" },
    });
  });

  it("an approval after a correction is in force and clears the shown correction", async () => {
    const { documentId, ids } = await extractedInvoice();

    await review(ids.total_amount!, {
      action: "correct",
      correctedValue: "5230.30",
      correctedCurrency: "USD",
    });
    const res = await review(ids.total_amount!, { action: "approve" });

    expect(res.body.reviewState).toBe("approved");
    expect(await reviewCount(ids.total_amount)).toBe(2);
    expect(await detailValue(documentId, "total_amount")).toMatchObject({
      reviewState: "approved",
      review: { action: "approve", correctedValue: null, correctedCurrency: null },
    });
  });

  it("several reviews submitted back-to-back: the last one submitted is in force", async () => {
    const { documentId, ids } = await extractedInvoice();
    const submissions = [
      { action: "approve", note: "r1" },
      { action: "correct", correctedValue: "2025-10-15", note: "r2" },
      { action: "approve", note: "r3" },
      { action: "correct", correctedValue: "2025-10-16", note: "r4" },
      { action: "correct", correctedValue: "2025-10-17", note: "r5" },
    ];

    for (const body of submissions) {
      expect((await review(ids.due_date!, body)).status).toBe(201);
    }

    expect(await reviewCount(ids.due_date)).toBe(5);
    expect(await detailValue(documentId, "due_date")).toMatchObject({
      value: "2025-10-14",
      reviewState: "corrected",
      review: { correctedValue: "2025-10-17", note: "r5" },
    });
  });

  it("reviews submitted concurrently are all kept and none is lost", async () => {
    const { documentId, ids } = await extractedInvoice();
    const notes = ["a", "b", "c", "d"];

    const responses = await Promise.all(
      notes.map((note) => review(ids.invoice_number!, { action: "approve", note })),
    );

    expect(responses.map((r) => r.status)).toEqual([201, 201, 201, 201]);
    expect(await reviewCount(ids.invoice_number)).toBe(4);
    const shown = await detailValue(documentId, "invoice_number");
    expect(shown.reviewState).toBe("approved");
    expect(notes).toContain(shown.review?.note);
  });

  it("re-reviewing a carried-over value makes it the reviewer's own (no longer carried over)", async () => {
    const documentId = await seedDocument(prisma, {
      versions: [
        { versionNo: 1, status: "extracted", parsedText: INVOICE_V1 },
        { versionNo: 2, status: "extracted", parsedText: INVOICE_V2 },
      ],
    });
    const v1 = await seedValues(documentId, 1, INVOICE_V1, [INVOICE_NUMBER]);
    const v2 = await seedValues(documentId, 2, INVOICE_V2, [INVOICE_NUMBER]);
    const original = await prisma.review.create({
      data: { valueId: v1.invoice_number!, action: "approve" },
    });
    await prisma.review.create({
      data: { valueId: v2.invoice_number!, action: "approve", carriedFromReviewId: original.id },
    });
    expect((await detailValue(documentId, "invoice_number")).reviewState).toBe("carried_over");

    const res = await review(v2.invoice_number!, {
      action: "correct",
      correctedValue: "INV-2025-0847A",
    });

    expect(res.body).toMatchObject({ reviewState: "corrected", review: { carriedOver: false } });
    expect(await detailValue(documentId, "invoice_number")).toMatchObject({
      reviewState: "corrected",
      review: { correctedValue: "INV-2025-0847A", carriedOver: false },
    });
  });
});

// --- gaps -------------------------------------------------------------------------------------

describe("POST /values/:id/review — gaps", () => {
  it("approving a gap confirms it absent: approved, value stays null with its reason", async () => {
    const { documentId, ids } = await extracted("market_report", REPORT, [MEDIAN_INCOME_GAP]);

    const res = await review(ids.median_household_income!, {
      action: "approve",
      note: "not in report",
    });

    expect(res.status).toBe(201);
    expect(res.body.reviewState).toBe("approved");
    expect(await detailValue(documentId, "median_household_income")).toMatchObject({
      value: null,
      gapReason: "not_found",
      gapDetail: MEDIAN_INCOME_GAP.gapDetail,
      reviewState: "approved",
      review: { action: "approve", correctedValue: null, note: "not in report" },
    });
  });

  it("correcting a string gap fills it in beside the gap, which stays visible", async () => {
    const { documentId, ids } = await extractedInvoice();
    const before = await valueRow(ids.vendor_name!);

    const res = await review(ids.vendor_name!, {
      action: "correct",
      correctedValue: "MERIDIAN OFFICE SUPPLIES LLC",
    });

    expect(res.status).toBe(201);
    expect(await valueRow(ids.vendor_name!)).toStrictEqual(before);
    expect(await detailValue(documentId, "vendor_name")).toMatchObject({
      value: null,
      gapReason: "evidence_not_in_text",
      reviewState: "corrected",
      review: { correctedValue: "MERIDIAN OFFICE SUPPLIES LLC", correctedCurrency: null },
    });
  });

  it("correcting a money gap stores the amount with the reviewer's currency", async () => {
    const { documentId, ids } = await extracted("market_report", REPORT, [MEDIAN_INCOME_GAP]);

    const res = await review(ids.median_household_income!, {
      action: "correct",
      correctedValue: "78500",
      correctedCurrency: "USD",
    });

    expect(res.status).toBe(201);
    expect(await detailValue(documentId, "median_household_income")).toMatchObject({
      value: null,
      currency: null,
      reviewState: "corrected",
      review: { correctedValue: "78500", correctedCurrency: "USD" },
    });
  });

  it("correcting a money gap without a currency is rejected (a gap has none to inherit)", async () => {
    const { ids } = await extracted("market_report", REPORT, [MEDIAN_INCOME_GAP]);

    const res = await review(ids.median_household_income!, {
      action: "correct",
      correctedValue: "78500",
    });

    expect(res.status).toBe(422);
    expect(res.body.error.details).toEqual([
      expect.objectContaining({ field: "correctedCurrency" }),
    ]);
  });
});

// --- 422 --------------------------------------------------------------------------------------

describe("POST /values/:id/review — invalid input → 422, nothing stored", () => {
  async function expect422(field: string, body: unknown, rejectedField: string | null) {
    const seeded = await Promise.all([
      extractedInvoice(),
      extracted("lease", LEASE, [TERM_MONTHS]),
      extracted("market_report", REPORT, [VACANCY_RATE]),
    ]);
    const valueId = seeded.map((s) => s.ids[field]).find(Boolean)!;

    const res = await review(valueId, body);

    expect(res.status).toBe(422);
    expect(res.body.error).toMatchObject({
      code: "VALIDATION_FAILED",
      message: expect.any(String),
    });
    if (rejectedField !== null) {
      expect(res.body.error.details).toEqual(
        expect.arrayContaining([expect.objectContaining({ field: rejectedField })]),
      );
    }
    expect(await reviewCount()).toBe(0);
  }

  it.each([
    ["string", "invoice_number", "   "],
    ["date", "due_date", "14/10/2025"],
    ["date", "due_date", "October 14, 2025"],
    ["date", "due_date", "2025-02-30"],
    ["date", "due_date", "2025-13-01"],
    ["date", "due_date", "2025-10-14T00:00:00Z"],
    ["money", "total_amount", "$5,230.29"],
    ["money", "total_amount", "5,230.29"],
    ["money", "total_amount", "5230.29 USD"],
    ["number", "term_months", "24 months"],
    ["number", "term_months", "twenty-four"],
    ["percent", "vacancy_rate", "4.2%"],
    ["percent", "vacancy_rate", "four"],
  ])("rejects a %s correction %j not in canonical form", async (_type, field, correctedValue) => {
    const body: Record<string, string> = { action: "correct", correctedValue };
    if (field === "total_amount") body.correctedCurrency = "USD";
    await expect422(field, body, "correctedValue");
  });

  it("rejects a correction without correctedValue", async () => {
    await expect422("due_date", { action: "correct", note: "fix" }, "correctedValue");
  });

  it("rejects a correction whose correctedValue is not a string", async () => {
    await expect422("term_months", { action: "correct", correctedValue: 24 }, "correctedValue");
  });

  it("rejects a money correction without a currency", async () => {
    await expect422(
      "total_amount",
      { action: "correct", correctedValue: "5230.30" },
      "correctedCurrency",
    );
  });

  it.each(["usd", "US", "USDT", "US$", "$", "12A", ""])(
    "rejects a money correction with non-ISO-shaped currency %j",
    async (correctedCurrency) => {
      await expect422(
        "total_amount",
        { action: "correct", correctedValue: "5230.30", correctedCurrency },
        "correctedCurrency",
      );
    },
  );

  it.each([
    ["string", "invoice_number", "INV-2025-0848"],
    ["date", "due_date", "2025-10-15"],
    ["number", "term_months", "36"],
    ["percent", "vacancy_rate", "4.3"],
  ])("rejects a currency on a %s correction", async (_type, field, correctedValue) => {
    await expect422(
      field,
      { action: "correct", correctedValue, correctedCurrency: "USD" },
      "correctedCurrency",
    );
  });

  it.each([
    { action: "approve", correctedValue: "INV-2025-0848" },
    { action: "approve", correctedCurrency: "USD" },
    { action: "approve", reviewer: "alice" },
    { action: "correct", correctedValue: "INV-2025-0848", value: "INV-2025-0848" },
  ])("rejects unknown keys for the action: %j", async (body) => {
    await expect422("invoice_number", body, null);
  });

  it.each([{}, { action: "reject" }, { action: "APPROVE" }, { note: "looks fine" }])(
    "rejects a missing or unknown action: %j",
    async (body) => {
      await expect422("invoice_number", body, "action");
    },
  );

  it("rejects a note over 1000 characters", async () => {
    await expect422("invoice_number", { action: "approve", note: "x".repeat(1001) }, "note");
  });

  it("rejects a non-string note", async () => {
    await expect422("invoice_number", { action: "approve", note: 5 }, "note");
  });
});

// --- 404 --------------------------------------------------------------------------------------

describe("POST /values/:id/review — unknown value → 404", () => {
  it("returns 404 NOT_FOUND for a well-formed id that matches no value", async () => {
    await extractedInvoice();

    const res = await review(randomUUID(), { action: "approve" });

    expect(res.status).toBe(404);
    expect(res.body.error).toMatchObject({ code: "NOT_FOUND", message: expect.any(String) });
    expect(await reviewCount()).toBe(0);
  });

  it.each(["not-a-uuid", "123", "doc-invoice-001", "00000000-0000-0000-0000"])(
    "returns 404 NOT_FOUND (not 500) for a malformed id %j",
    async (id) => {
      const res = await review(id, { action: "approve" });

      expect(res.status).toBe(404);
      expect(res.body.error).toMatchObject({ code: "NOT_FOUND" });
    },
  );

  it("returns 404 before judging the correction: unknown id with a non-canonical date", async () => {
    const res = await review(randomUUID(), { action: "correct", correctedValue: "14/10/2025" });

    expect(res.status).toBe(404);
  });
});

// --- 409 --------------------------------------------------------------------------------------

describe("POST /values/:id/review — not reviewable → 409, nothing stored", () => {
  async function expect409(valueId: string) {
    const res = await review(valueId, { action: "approve" });

    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({
      code: "VALUE_NOT_REVIEWABLE",
      message: expect.any(String),
    });
    expect(await reviewCount(valueId)).toBe(0);
  }

  it.each<VersionStatus>(["queued", "extracting", "extracted", "failed"])(
    "refuses a value of v1 when the current version v2 is %s",
    async (v2Status) => {
      const documentId = await seedDocument(prisma, {
        versions: [
          { versionNo: 1, status: "extracted", parsedText: INVOICE_V1 },
          { versionNo: 2, status: v2Status, parsedText: INVOICE_V2 },
        ],
      });
      const v1 = await seedValues(documentId, 1, INVOICE_V1, [DUE_DATE]);

      await expect409(v1.due_date!);
    },
  );

  it("refuses a value of a superseded version", async () => {
    // A superseded version never gets values in normal operation; a stray row must still be
    // refused rather than reviewed.
    const documentId = await seedDocument(prisma, {
      versions: [
        { versionNo: 1, status: "superseded", parsedText: INVOICE_V1 },
        { versionNo: 2, status: "extracted", parsedText: INVOICE_V2 },
      ],
    });
    const v1 = await seedValues(documentId, 1, INVOICE_V1, [INVOICE_NUMBER]);

    await expect409(v1.invoice_number!);
  });

  it("refuses a value of a superseded version even if it is the newest", async () => {
    const documentId = await seedDocument(prisma, {
      versions: [{ versionNo: 1, status: "superseded", parsedText: INVOICE_V1 }],
    });
    const v1 = await seedValues(documentId, 1, INVOICE_V1, [INVOICE_NUMBER]);

    await expect409(v1.invoice_number!);
  });

  it.each<VersionStatus>(["queued", "extracting", "failed"])(
    "refuses a value of the current version while it is %s",
    async (status) => {
      const documentId = await seedDocument(prisma, {
        versions: [{ versionNo: 1, status, parsedText: INVOICE_V1 }],
      });
      const ids = await seedValues(documentId, 1, INVOICE_V1, [INVOICE_NUMBER]);

      await expect409(ids.invoice_number!);
    },
  );

  it("refuses a correction of an older version too, and leaves its values untouched", async () => {
    const documentId = await seedDocument(prisma, {
      versions: [
        { versionNo: 1, status: "extracted", parsedText: INVOICE_V1 },
        { versionNo: 2, status: "extracted", parsedText: INVOICE_V2 },
      ],
    });
    const v1 = await seedValues(documentId, 1, INVOICE_V1, [TOTAL_AMOUNT]);
    const before = await valueRow(v1.total_amount!);

    const res = await review(v1.total_amount!, {
      action: "correct",
      correctedValue: "5230.30",
      correctedCurrency: "USD",
    });

    expect(res.status).toBe(409);
    expect(await valueRow(v1.total_amount!)).toStrictEqual(before);
    expect(await reviewCount()).toBe(0);
  });

  it("validates before checking reviewability: invalid correction on an old version is 422", async () => {
    const documentId = await seedDocument(prisma, {
      versions: [
        { versionNo: 1, status: "extracted", parsedText: INVOICE_V1 },
        { versionNo: 2, status: "queued" },
      ],
    });
    const v1 = await seedValues(documentId, 1, INVOICE_V1, [DUE_DATE]);

    const res = await review(v1.due_date!, { action: "correct", correctedValue: "14/10/2025" });

    expect(res.status).toBe(422);
    expect(res.body.error.details).toEqual([expect.objectContaining({ field: "correctedValue" })]);
  });

  it("becomes reviewable again only through the new version: v1 refused, v2 accepted", async () => {
    const documentId = await seedDocument(prisma, {
      versions: [
        { versionNo: 1, status: "extracted", parsedText: INVOICE_V1 },
        { versionNo: 2, status: "extracted", parsedText: INVOICE_V2 },
      ],
    });
    const v1 = await seedValues(documentId, 1, INVOICE_V1, [INVOICE_NUMBER]);
    const v2 = await seedValues(documentId, 2, INVOICE_V2, [INVOICE_NUMBER]);

    const old = await review(v1.invoice_number!, { action: "approve" });
    const current = await review(v2.invoice_number!, { action: "approve" });

    expect(old.status).toBe(409);
    expect(current.status).toBe(201);
  });
});

// --- history ----------------------------------------------------------------------------------

describe("POST /values/:id/review — earlier versions' reviews stay queryable", () => {
  it("after uploading v2, v1's reviews are still returned by GET /documents/:id?version=1", async () => {
    const { documentId, ids } = await extractedInvoice();
    await review(ids.due_date!, { action: "approve", note: "first look" });
    await review(ids.due_date!, {
      action: "correct",
      correctedValue: "2025-10-15",
      note: "typo in PDF",
    });
    await review(ids.total_amount!, { action: "approve" });

    const upload = await uploadVersion(documentId);
    expect(upload.status).toBe(201);

    const res = await request(app).get(`/documents/${documentId}?version=1`);
    expect(res.status).toBe(200);
    const body = res.body as DocumentDetailDto;
    expect(body.currentVersion).toBe(2);
    expect(body.version).toMatchObject({ versionNo: 1, status: "extracted" });
    const byField = Object.fromEntries(body.values.map((v) => [v.field, v]));
    expect(byField.due_date).toMatchObject({
      value: "2025-10-14",
      reviewState: "corrected",
      review: { correctedValue: "2025-10-15", note: "typo in PDF" },
    });
    expect(byField.total_amount).toMatchObject({ reviewState: "approved" });
    expect(byField.invoice_number).toMatchObject({ reviewState: "pending" });
    expect(await reviewCount()).toBe(3);
  });

  it("after uploading v2, v1's values can no longer be reviewed", async () => {
    const { documentId, ids } = await extractedInvoice();
    await uploadVersion(documentId);

    const res = await review(ids.invoice_number!, { action: "approve" });

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("VALUE_NOT_REVIEWABLE");
  });
});

// --- concurrency ------------------------------------------------------------------------------

describe("POST /values/:id/review — racing a new-version upload", () => {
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

  it("a review that lands first is written on v1 while v1 was current; the upload then succeeds", async () => {
    const { documentId, ids } = await extractedInvoice();

    const [reviewed, upload] = await inOrderBehindLock(
      documentId,
      async () => review(ids.due_date!, { action: "approve", note: "before v2" }),
      async () => uploadVersion(documentId),
    );

    expect(reviewed.status).toBe(201);
    expect(upload.status).toBe(201);
    expect(upload.body).toMatchObject({ currentVersion: 2, status: "queued" });
    expect(await detailValue(documentId, "due_date", "?version=1")).toMatchObject({
      reviewState: "approved",
      review: { note: "before v2" },
    });
  });

  it("a review that lands after the upload replaced v1 is refused with 409 and stores nothing", async () => {
    const { documentId, ids } = await extractedInvoice();

    const [upload, reviewed] = await inOrderBehindLock(
      documentId,
      async () => uploadVersion(documentId),
      async () => review(ids.due_date!, { action: "approve" }),
    );

    expect(upload.status).toBe(201);
    expect(reviewed.status).toBe(409);
    expect(reviewed.body.error.code).toBe("VALUE_NOT_REVIEWABLE");
    expect(await reviewCount()).toBe(0);
    expect((await detailValue(documentId, "due_date", "?version=1")).reviewState).toBe("pending");
  });
});
