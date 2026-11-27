import { randomUUID } from "node:crypto";
import type { DocumentDetailDto, ValueDto } from "@lomi/contracts";
import { FIELDS } from "@lomi/core";
import type { PrismaClient, ReviewAction, VersionStatus } from "@lomi/db";
import { createTestPrisma, resetDatabase } from "@lomi/testing";
import type { Express } from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  buildApp,
  minutesAfter,
  parsedFixture,
  seedDocument,
  type VersionSeed,
} from "./helpers.js";

// GET /documents/:id against real Postgres. Brief: "current version, status, and the extracted
// values once ready"; each value carries its evidence; gaps with reasons; changed values show
// "the previous version's value and review beside it"; "earlier versions and their reviews remain
// queryable". Decided (docs/decisions.md): corrections are annotations, review states are
// mutually exclusive, the previous version is the latest earlier *extracted* one.

const V1_TEXT = parsedFixture("invoice-001");
const V2_TEXT = parsedFixture("invoice-001.v2");
const T0 = new Date("2026-01-01T00:00:00Z");

interface FieldSeed {
  field: string;
  fieldType: string;
  value: string | null;
  sourceText: string | null;
  currency?: string;
  // Must appear in the version's text; offsets are computed from it.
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
const ISSUE_DATE: FieldSeed = {
  field: "issue_date",
  fieldType: "date",
  value: "2025-09-14",
  sourceText: "2025-09-14",
  evidence: "Issue Date: 2025-09-14",
};
const VENDOR_NAME: FieldSeed = {
  field: "vendor_name",
  fieldType: "string",
  value: "MERIDIAN OFFICE SUPPLIES LLC",
  sourceText: "MERIDIAN OFFICE SUPPLIES LLC",
  evidence: "MERIDIAN OFFICE SUPPLIES LLC",
};
// Fixture trap: an LLM re-casing the vendor fails the verbatim check and is stored as a gap.
const VENDOR_NAME_GAP: FieldSeed = {
  field: "vendor_name",
  fieldType: "string",
  value: null,
  sourceText: null,
  evidence: null,
  gapReason: "evidence_not_in_text",
  gapDetail: 'Quoted evidence "Meridian Office Supplies LLC" does not appear in the text',
};

const V1_FIELDS: FieldSeed[] = [
  INVOICE_NUMBER,
  ISSUE_DATE,
  {
    field: "due_date",
    fieldType: "date",
    value: "2025-10-14",
    sourceText: "2025-10-14",
    evidence: "Due Date: 2025-10-14",
  },
  VENDOR_NAME,
  {
    field: "total_amount",
    fieldType: "money",
    value: "5230.29",
    sourceText: "$5,230.29",
    currency: "USD",
    evidence: "Total Due: $5,230.29",
  },
];

// Invoice v2 changes due_date and total_amount only (docs/fixtures.md).
const V2_FIELDS: FieldSeed[] = [
  INVOICE_NUMBER,
  ISSUE_DATE,
  {
    field: "due_date",
    fieldType: "date",
    value: "2025-11-13",
    sourceText: "2025-11-13",
    evidence: "Due Date: 2025-11-13",
  },
  VENDOR_NAME,
  {
    field: "total_amount",
    fieldType: "money",
    value: "6126.45",
    sourceText: "$6,126.45",
    currency: "USD",
    evidence: "Total Due: $6,126.45",
  },
];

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

function seedInvoice(versions: VersionSeed[]): Promise<string> {
  return seedDocument(prisma, { type: "invoice", title: "Meridian invoice", versions });
}

async function versionId(documentId: string, versionNo: number): Promise<string> {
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
  const id = await versionId(documentId, versionNo);
  const ids: Record<string, string> = {};
  for (const seed of fields) {
    let evidenceStart: number | null = null;
    if (seed.evidence !== null) {
      evidenceStart = text.indexOf(seed.evidence);
      if (evidenceStart < 0) throw new Error(`test setup: "${seed.evidence}" not in text`);
    }
    const row = await prisma.extractedValue.create({
      data: {
        versionId: id,
        field: seed.field,
        fieldType: seed.fieldType,
        value: seed.value,
        sourceText: seed.sourceText,
        currency: seed.currency ?? null,
        evidence: seed.evidence,
        evidenceStart,
        evidenceEnd: seed.evidence === null ? null : evidenceStart! + seed.evidence.length,
        gapReason: seed.gapReason ?? null,
        gapDetail: seed.gapDetail ?? null,
      },
    });
    ids[seed.field] = row.id;
  }
  return ids;
}

interface ReviewSeed {
  id?: string;
  action: ReviewAction;
  correctedValue?: string;
  note?: string;
  carriedFromReviewId?: string;
  createdAt: Date;
}

async function seedReview(valueId: string, review: ReviewSeed): Promise<string> {
  const row = await prisma.review.create({ data: { valueId, ...review } });
  return row.id;
}

async function getDetail(
  id: string,
  query = "",
): Promise<{ status: number; body: DocumentDetailDto }> {
  const res = await request(app).get(`/documents/${encodeURIComponent(id)}${query}`);
  return { status: res.status, body: res.body };
}

function valueOf(body: DocumentDetailDto, field: string): ValueDto {
  const value = body.values.find((v) => v.field === field);
  if (!value) throw new Error(`no value for ${field}`);
  return value;
}

// --- tests ------------------------------------------------------------------------------------

describe("GET /documents/:id — version without values", () => {
  it.each<VersionStatus>(["queued", "extracting", "superseded"])(
    "shows a %s version's status with no values yet",
    async (status) => {
      const id = await seedInvoice([{ versionNo: 1, status }]);

      const { status: http, body } = await getDetail(id);

      expect(http).toBe(200);
      expect(body.version).toMatchObject({ versionNo: 1, status, lastError: null, text: null });
      expect(body.values).toEqual([]);
    },
  );

  it("shows a failed version's status and error, keeping its parsed text", async () => {
    const id = await seedInvoice([
      {
        versionNo: 1,
        status: "failed",
        parsedText: V1_TEXT,
        lastError: "LLM response was not valid JSON",
      },
    ]);

    const { status, body } = await getDetail(id);

    expect(status).toBe(200);
    expect(body.version).toMatchObject({
      versionNo: 1,
      status: "failed",
      lastError: "LLM response was not valid JSON",
      text: V1_TEXT,
    });
    expect(body.values).toEqual([]);
  });

  it("shows the current version by default even when only an earlier one has values", async () => {
    const id = await seedInvoice([
      { versionNo: 1, status: "extracted", parsedText: V1_TEXT },
      { versionNo: 2, status: "queued" },
    ]);
    await seedValues(id, 1, V1_TEXT, V1_FIELDS);

    const { body } = await getDetail(id);

    expect(body.currentVersion).toBe(2);
    expect(body.version).toMatchObject({ versionNo: 2, status: "queued" });
    expect(body.values).toEqual([]);
  });
});

describe("GET /documents/:id — extracted values", () => {
  it("returns values in the document type's field order, not insertion or alphabetical order", async () => {
    const id = await seedInvoice([{ versionNo: 1, status: "extracted", parsedText: V1_TEXT }]);
    // Inserted reversed; alphabetical would start with due_date.
    await seedValues(id, 1, V1_TEXT, [...V1_FIELDS].reverse());

    const { body } = await getDetail(id);

    expect(body.values.map((v) => v.field)).toEqual(FIELDS.invoice.map((f) => f.field));
  });

  it("maps every field of an extracted value, with no review and no previous version", async () => {
    const id = await seedInvoice([{ versionNo: 1, status: "extracted", parsedText: V1_TEXT }]);
    const ids = await seedValues(id, 1, V1_TEXT, V1_FIELDS);
    const start = V1_TEXT.indexOf("Total Due: $5,230.29");

    const { body } = await getDetail(id);

    expect(valueOf(body, "total_amount")).toStrictEqual({
      id: ids.total_amount,
      field: "total_amount",
      fieldType: "money",
      value: "5230.29",
      sourceText: "$5,230.29",
      currency: "USD",
      evidence: "Total Due: $5,230.29",
      evidenceStart: start,
      evidenceEnd: start + "Total Due: $5,230.29".length,
      gapReason: null,
      gapDetail: null,
      reviewState: "pending",
      review: null,
      previous: null,
    });
  });

  it("returns the version's own parsed text, and every evidence equals its offsets' slice of it", async () => {
    const id = await seedInvoice([{ versionNo: 1, status: "extracted", parsedText: V1_TEXT }]);
    await seedValues(id, 1, V1_TEXT, V1_FIELDS);

    const { body } = await getDetail(id);

    expect(body.version.text).toBe(V1_TEXT);
    expect(body.values).toHaveLength(5);
    for (const value of body.values) {
      expect(body.version.text!.slice(value.evidenceStart!, value.evidenceEnd!)).toBe(
        value.evidence,
      );
    }
  });

  it("shows a gap with its reason and detail instead of hiding it", async () => {
    const id = await seedInvoice([{ versionNo: 1, status: "extracted", parsedText: V1_TEXT }]);
    await seedValues(id, 1, V1_TEXT, [
      ...V1_FIELDS.filter((f) => f.field !== "vendor_name"),
      VENDOR_NAME_GAP,
    ]);

    const { body } = await getDetail(id);

    expect(body.values).toHaveLength(5);
    expect(valueOf(body, "vendor_name")).toMatchObject({
      value: null,
      sourceText: null,
      evidence: null,
      evidenceStart: null,
      evidenceEnd: null,
      gapReason: "evidence_not_in_text",
      gapDetail: VENDOR_NAME_GAP.gapDetail,
      reviewState: "pending",
    });
  });

  it("lists all versions in ascending order with status and ISO creation time", async () => {
    const id = await seedInvoice([
      { versionNo: 2, status: "superseded", createdAt: minutesAfter(T0, 1) },
      { versionNo: 1, status: "extracted", createdAt: T0 },
      { versionNo: 3, status: "extracting", createdAt: minutesAfter(T0, 2) },
    ]);

    const { body } = await getDetail(id);

    expect(body.currentVersion).toBe(3);
    expect(body.version.createdAt).toBe("2026-01-01T00:02:00.000Z");
    expect(body.versions).toStrictEqual([
      { versionNo: 1, status: "extracted", createdAt: "2026-01-01T00:00:00.000Z" },
      { versionNo: 2, status: "superseded", createdAt: "2026-01-01T00:01:00.000Z" },
      { versionNo: 3, status: "extracting", createdAt: "2026-01-01T00:02:00.000Z" },
    ]);
  });
});

describe("GET /documents/:id — reviews", () => {
  async function seedReviewedInvoice(): Promise<{ id: string; ids: Record<string, string> }> {
    const id = await seedInvoice([{ versionNo: 1, status: "extracted", parsedText: V1_TEXT }]);
    return { id, ids: await seedValues(id, 1, V1_TEXT, V1_FIELDS) };
  }

  it("is pending for a value without a review", async () => {
    const { id } = await seedReviewedInvoice();

    const { body } = await getDetail(id);

    expect(body.values.map((v) => v.reviewState)).toEqual(Array(5).fill("pending"));
  });

  it("is approved after an approval", async () => {
    const { id, ids } = await seedReviewedInvoice();
    await seedReview(ids.invoice_number!, { action: "approve", note: "matches", createdAt: T0 });

    const { body } = await getDetail(id);

    expect(valueOf(body, "invoice_number")).toMatchObject({
      reviewState: "approved",
      review: {
        action: "approve",
        correctedValue: null,
        note: "matches",
        createdAt: T0.toISOString(),
        carriedOver: false,
      },
    });
  });

  it("is corrected with the correction beside the unchanged extracted value", async () => {
    const { id, ids } = await seedReviewedInvoice();
    await seedReview(ids.vendor_name!, {
      action: "correct",
      correctedValue: "Meridian Office Supplies LLC",
      note: "use title case",
      createdAt: T0,
    });

    const { body } = await getDetail(id);

    expect(valueOf(body, "vendor_name")).toMatchObject({
      value: "MERIDIAN OFFICE SUPPLIES LLC",
      sourceText: "MERIDIAN OFFICE SUPPLIES LLC",
      reviewState: "corrected",
      review: {
        action: "correct",
        correctedValue: "Meridian Office Supplies LLC",
        note: "use title case",
        carriedOver: false,
      },
    });
  });

  // "Latest" is the last review written (reviews are append-only; seq records insertion order),
  // not the one with the newest timestamp or id.
  it("uses the most recently written review when a value has several", async () => {
    const { id, ids } = await seedReviewedInvoice();
    await seedReview(ids.due_date!, { action: "approve", createdAt: T0 });
    await seedReview(ids.due_date!, {
      action: "correct",
      correctedValue: "2025-10-15",
      createdAt: minutesAfter(T0, 5),
    });
    await seedReview(ids.total_amount!, {
      action: "correct",
      correctedValue: "5230.30",
      createdAt: T0,
    });
    await seedReview(ids.total_amount!, { action: "approve", createdAt: minutesAfter(T0, 5) });

    const { body } = await getDetail(id);

    expect(valueOf(body, "due_date")).toMatchObject({
      value: "2025-10-14",
      reviewState: "corrected",
      review: { action: "correct", correctedValue: "2025-10-15" },
    });
    expect(valueOf(body, "total_amount")).toMatchObject({
      value: "5230.29",
      reviewState: "approved",
      review: { action: "approve", correctedValue: null },
    });
  });

  it("picks the last-written review for reviews made in the same millisecond, whatever their ids", async () => {
    const { id, ids } = await seedReviewedInvoice();
    // Ids deliberately ordered against insertion order for one value and with it for the other,
    // so neither the timestamp nor the id can be what decides.
    await seedReview(ids.invoice_number!, {
      id: "00000000-0000-4000-8000-000000000002",
      action: "approve",
      createdAt: T0,
    });
    await seedReview(ids.invoice_number!, {
      id: "00000000-0000-4000-8000-000000000001",
      action: "correct",
      correctedValue: "INV-2025-0848",
      createdAt: T0,
    });
    await seedReview(ids.issue_date!, {
      id: "00000000-0000-4000-8000-000000000011",
      action: "correct",
      correctedValue: "2025-09-15",
      createdAt: T0,
    });
    await seedReview(ids.issue_date!, {
      id: "00000000-0000-4000-8000-000000000012",
      action: "approve",
      createdAt: T0,
    });

    const { body } = await getDetail(id);

    expect(valueOf(body, "invoice_number").reviewState).toBe("corrected");
    expect(valueOf(body, "issue_date").reviewState).toBe("approved");
  });

  it("is carried over, keeping the carried correction, when the latest review came from the previous version", async () => {
    const id = await seedInvoice([
      { versionNo: 1, status: "extracted", parsedText: V1_TEXT },
      { versionNo: 2, status: "extracted", parsedText: V2_TEXT },
    ]);
    const v1 = await seedValues(id, 1, V1_TEXT, V1_FIELDS);
    const v2 = await seedValues(id, 2, V2_TEXT, V2_FIELDS);
    const v1Approval = await seedReview(v1.invoice_number!, { action: "approve", createdAt: T0 });
    const v1Correction = await seedReview(v1.vendor_name!, {
      action: "correct",
      correctedValue: "Meridian Office Supplies LLC",
      note: "use title case",
      createdAt: T0,
    });
    const later = minutesAfter(T0, 10);
    await seedReview(v2.invoice_number!, {
      action: "approve",
      carriedFromReviewId: v1Approval,
      createdAt: later,
    });
    await seedReview(v2.vendor_name!, {
      action: "correct",
      correctedValue: "Meridian Office Supplies LLC",
      note: "use title case",
      carriedFromReviewId: v1Correction,
      createdAt: later,
    });

    const { body } = await getDetail(id);

    expect(valueOf(body, "invoice_number")).toMatchObject({
      reviewState: "carried_over",
      review: { action: "approve", carriedOver: true },
    });
    expect(valueOf(body, "vendor_name")).toMatchObject({
      value: "MERIDIAN OFFICE SUPPLIES LLC",
      reviewState: "carried_over",
      review: {
        action: "correct",
        correctedValue: "Meridian Office Supplies LLC",
        carriedOver: true,
      },
    });
  });

  it("is no longer carried over once the reviewer reviews the carried value again", async () => {
    const id = await seedInvoice([
      { versionNo: 1, status: "extracted", parsedText: V1_TEXT },
      { versionNo: 2, status: "extracted", parsedText: V2_TEXT },
    ]);
    const v1 = await seedValues(id, 1, V1_TEXT, V1_FIELDS);
    const v2 = await seedValues(id, 2, V2_TEXT, V2_FIELDS);
    const v1Approval = await seedReview(v1.issue_date!, { action: "approve", createdAt: T0 });
    await seedReview(v2.issue_date!, {
      action: "approve",
      carriedFromReviewId: v1Approval,
      createdAt: minutesAfter(T0, 1),
    });
    await seedReview(v2.issue_date!, { action: "approve", createdAt: minutesAfter(T0, 2) });

    const { body } = await getDetail(id);

    expect(valueOf(body, "issue_date")).toMatchObject({
      reviewState: "approved",
      review: { carriedOver: false },
    });
  });
});

describe("GET /documents/:id — previous version beside each value", () => {
  it("pairs each v2 value with the same field from v1, including v1's latest review", async () => {
    const id = await seedInvoice([
      { versionNo: 1, status: "extracted", parsedText: V1_TEXT },
      { versionNo: 2, status: "extracted", parsedText: V2_TEXT },
    ]);
    const v1 = await seedValues(id, 1, V1_TEXT, V1_FIELDS);
    await seedValues(id, 2, V2_TEXT, V2_FIELDS);
    await seedReview(v1.due_date!, { action: "approve", createdAt: T0 });
    await seedReview(v1.total_amount!, { action: "approve", createdAt: T0 });
    await seedReview(v1.total_amount!, {
      action: "correct",
      correctedValue: "5230.30",
      note: "rounding",
      createdAt: minutesAfter(T0, 1),
    });

    const { body } = await getDetail(id);

    // v2's changed values are pending with v1's value and review beside them.
    expect(valueOf(body, "due_date")).toMatchObject({
      value: "2025-11-13",
      reviewState: "pending",
      previous: {
        versionNo: 1,
        value: "2025-10-14",
        sourceText: "2025-10-14",
        currency: null,
        review: { action: "approve", correctedValue: null, carriedOver: false },
      },
    });
    expect(valueOf(body, "total_amount").previous).toStrictEqual({
      versionNo: 1,
      value: "5230.29",
      sourceText: "$5,230.29",
      currency: "USD",
      gapReason: null,
      review: {
        action: "correct",
        correctedValue: "5230.30",
        correctedCurrency: null,
        note: "rounding",
        createdAt: minutesAfter(T0, 1).toISOString(),
        carriedOver: false,
      },
    });
    // An unreviewed v1 value still appears, with no review.
    expect(valueOf(body, "invoice_number").previous).toMatchObject({
      versionNo: 1,
      value: "INV-2025-0847",
      review: null,
    });
  });

  it("shows why a field was a gap in the previous version, not just a null value", async () => {
    const id = await seedInvoice([
      { versionNo: 1, status: "extracted", parsedText: V1_TEXT },
      { versionNo: 2, status: "extracted", parsedText: V2_TEXT },
    ]);
    await seedValues(
      id,
      1,
      V1_TEXT,
      V1_FIELDS.map((f) => (f.field === "vendor_name" ? VENDOR_NAME_GAP : f)),
    );
    await seedValues(id, 2, V2_TEXT, V2_FIELDS);

    const { body } = await getDetail(id);

    expect(valueOf(body, "vendor_name").previous).toMatchObject({
      versionNo: 1,
      value: null,
      gapReason: "evidence_not_in_text",
    });
    expect(valueOf(body, "invoice_number").previous?.gapReason).toBeNull();
  });

  it("has no previous value for the first version", async () => {
    const id = await seedInvoice([
      { versionNo: 1, status: "extracted", parsedText: V1_TEXT },
      { versionNo: 2, status: "extracted", parsedText: V2_TEXT },
    ]);
    await seedValues(id, 1, V1_TEXT, V1_FIELDS);
    await seedValues(id, 2, V2_TEXT, V2_FIELDS);

    const { body } = await getDetail(id, "?version=1");

    expect(body.values.map((v) => v.previous)).toEqual(Array(5).fill(null));
  });

  it("compares against the latest earlier extracted version, not the first", async () => {
    const id = await seedInvoice([
      { versionNo: 1, status: "extracted", parsedText: V1_TEXT },
      { versionNo: 2, status: "extracted", parsedText: V2_TEXT },
      { versionNo: 3, status: "extracted", parsedText: V2_TEXT },
    ]);
    await seedValues(id, 1, V1_TEXT, V1_FIELDS);
    await seedValues(id, 2, V2_TEXT, V2_FIELDS);
    await seedValues(id, 3, V2_TEXT, V2_FIELDS);

    const { body } = await getDetail(id);

    expect(valueOf(body, "due_date").previous).toMatchObject({
      versionNo: 2,
      value: "2025-11-13",
    });
  });

  it.each<VersionStatus>(["superseded", "failed"])(
    "skips a %s version in between and compares v3 with v1",
    async (skipped) => {
      const id = await seedInvoice([
        { versionNo: 1, status: "extracted", parsedText: V1_TEXT },
        { versionNo: 2, status: skipped, parsedText: V2_TEXT },
        { versionNo: 3, status: "extracted", parsedText: V2_TEXT },
      ]);
      const v1 = await seedValues(id, 1, V1_TEXT, V1_FIELDS);
      await seedValues(id, 3, V2_TEXT, V2_FIELDS);
      await seedReview(v1.total_amount!, { action: "approve", createdAt: T0 });

      const { body } = await getDetail(id);

      expect(valueOf(body, "total_amount").previous).toMatchObject({
        versionNo: 1,
        value: "5230.29",
        review: { action: "approve" },
      });
    },
  );

  it("has no previous value for a field the earlier version has no row for", async () => {
    const id = await seedInvoice([
      { versionNo: 1, status: "extracted", parsedText: V1_TEXT },
      { versionNo: 2, status: "extracted", parsedText: V2_TEXT },
    ]);
    await seedValues(
      id,
      1,
      V1_TEXT,
      V1_FIELDS.filter((f) => f.field !== "vendor_name"),
    );
    await seedValues(id, 2, V2_TEXT, V2_FIELDS);

    const { body } = await getDetail(id);

    expect(valueOf(body, "vendor_name").previous).toBeNull();
    expect(valueOf(body, "invoice_number").previous).not.toBeNull();
  });
});

describe("GET /documents/:id?version=N — earlier versions stay queryable", () => {
  it("shows v1 with its own text, values and reviews while currentVersion stays the highest", async () => {
    const id = await seedInvoice([
      { versionNo: 1, status: "extracted", parsedText: V1_TEXT },
      { versionNo: 2, status: "extracted", parsedText: V2_TEXT },
    ]);
    const v1 = await seedValues(id, 1, V1_TEXT, V1_FIELDS);
    const v2 = await seedValues(id, 2, V2_TEXT, V2_FIELDS);
    await seedReview(v1.due_date!, {
      action: "correct",
      correctedValue: "2025-10-15",
      createdAt: T0,
    });
    await seedReview(v2.due_date!, { action: "approve", createdAt: minutesAfter(T0, 1) });

    const { status, body } = await getDetail(id, "?version=1");

    expect(status).toBe(200);
    expect(body.currentVersion).toBe(2);
    expect(body.version).toMatchObject({ versionNo: 1, status: "extracted", text: V1_TEXT });
    expect(body.versions.map((v) => v.versionNo)).toEqual([1, 2]);
    expect(valueOf(body, "due_date")).toMatchObject({
      id: v1.due_date,
      value: "2025-10-14",
      evidence: "Due Date: 2025-10-14",
      reviewState: "corrected",
      review: { action: "correct", correctedValue: "2025-10-15" },
    });
    for (const value of body.values) {
      expect(V1_TEXT.slice(value.evidenceStart!, value.evidenceEnd!)).toBe(value.evidence);
    }
  });
});

describe("GET /documents/:id — errors", () => {
  it("returns 404 NOT_FOUND for an unknown document", async () => {
    const res = await request(app).get("/documents/no-such-document");

    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ error: { code: "NOT_FOUND" } });
  });

  it("returns 404 VERSION_NOT_FOUND for a version the document doesn't have", async () => {
    const id = await seedInvoice([{ versionNo: 1, status: "extracted", parsedText: V1_TEXT }]);

    const res = await request(app).get(`/documents/${id}?version=2`);

    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ error: { code: "VERSION_NOT_FOUND" } });
  });

  it.each(["0", "-1", "1.5", "abc", ""])("returns 422 for version=%j", async (version) => {
    const id = await seedInvoice([{ versionNo: 1, status: "extracted", parsedText: V1_TEXT }]);

    const res = await request(app).get(`/documents/${id}?version=${version}`);

    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({
      error: { code: "VALIDATION_FAILED", details: [{ field: "version" }] },
    });
  });
});

describe("GET /documents/:id — response shape", () => {
  // Every key at any depth, as "path.key", so a leak anywhere in the tree shows up.
  function keysOf(node: unknown, prefix = ""): string[] {
    if (Array.isArray(node)) return node.flatMap((item) => keysOf(item, `${prefix}[]`));
    if (node === null || typeof node !== "object") return [];
    return Object.entries(node).flatMap(([key, child]) => [
      `${prefix}${key}`,
      ...keysOf(child, `${prefix}${key}.`),
    ]);
  }

  it("contains no PDF bytes or internal columns (claim token, lease, attempts)", async () => {
    const id = await seedInvoice([
      { versionNo: 1, status: "extracted", parsedText: V1_TEXT },
      { versionNo: 2, status: "extracted", parsedText: V2_TEXT },
    ]);
    const v1 = await seedValues(id, 1, V1_TEXT, V1_FIELDS);
    await seedValues(id, 2, V2_TEXT, V2_FIELDS);
    await seedReview(v1.due_date!, { action: "approve", createdAt: T0 });
    // Non-null internals, so leaking them would put real data in the response.
    await prisma.documentVersion.update({
      where: { id: await versionId(id, 2) },
      data: { claimToken: randomUUID(), leaseExpiresAt: minutesAfter(new Date(), 5), attempts: 2 },
    });

    const { body } = await getDetail(id);

    const leaked = keysOf(body).filter((key) =>
      /pdf|claim|lease|attempt|versionid|valueid|documentid|updatedat/i.test(key),
    );
    expect(leaked).toEqual([]);
    expect(Object.keys(body).sort()).toEqual(
      ["currentVersion", "id", "title", "type", "values", "version", "versions"].sort(),
    );
    expect(Object.keys(body.version).sort()).toEqual(
      ["createdAt", "lastError", "status", "text", "versionNo"].sort(),
    );
    expect(Object.keys(valueOf(body, "due_date")).sort()).toEqual(
      [
        "id",
        "field",
        "fieldType",
        "value",
        "sourceText",
        "currency",
        "evidence",
        "evidenceStart",
        "evidenceEnd",
        "gapReason",
        "gapDetail",
        "reviewState",
        "review",
        "previous",
      ].sort(),
    );
    expect(Object.keys(valueOf(body, "due_date").previous!.review!).sort()).toEqual(
      ["action", "correctedValue", "correctedCurrency", "note", "createdAt", "carriedOver"].sort(),
    );
  });
});
