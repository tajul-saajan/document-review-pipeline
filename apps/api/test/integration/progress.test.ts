import type { DocumentSummaryDto, ProgressDto } from "@lomi/contracts";
import { PrismaClient, type ReviewAction, type VersionStatus } from "@lomi/db";
import { createTestPrisma, resetDatabase } from "@lomi/testing";
import type { Express } from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import { buildApp, parsedFixture, seedDocument } from "./helpers.js";

// GET /documents/:id/progress and the progress carried by GET /documents, against real Postgres.
// Brief: "GET /documents/:id/progress — counts of pending / approved / corrected / carried-over
// values"; the review UI's document list shows "extraction status, current version, and review
// progress". Decided (docs/decisions.md): the categories are mutually exclusive and add up to the
// total ("Progress categories"); the latest review (highest seq) decides a value's state and a
// review copied from the previous version counts as carried over ("Correction model"). Every value
// counts, gaps included. Only the document's current version is counted; until it is extracted
// the counts are zero and its status says why.

const INVOICE_V1 = parsedFixture("invoice-001");
const INVOICE_V2 = parsedFixture("invoice-001.v2");
const REPORT = parsedFixture("market-report-excerpt-001");

interface FieldSeed {
  field: string;
  fieldType: string;
  value: string | null;
  evidence: string | null;
  gapReason?: string;
}

const value = (field: string, fieldType: string, v: string, evidence: string): FieldSeed => ({
  field,
  fieldType,
  value: v,
  evidence,
});

// The invoice fields as extracted from v1; v2 changes due_date and total_amount only.
const V1_FIELDS: FieldSeed[] = [
  value("invoice_number", "string", "INV-2025-0847", "Invoice Number: INV-2025-0847"),
  value("issue_date", "date", "2025-09-14", "Issue Date: 2025-09-14"),
  value("due_date", "date", "2025-10-14", "Due Date: 2025-10-14"),
  value("vendor_name", "string", "MERIDIAN OFFICE SUPPLIES LLC", "MERIDIAN OFFICE SUPPLIES LLC"),
  value("total_amount", "money", "5230.29", "Total Due: $5,230.29"),
];
const V2_FIELDS: FieldSeed[] = [
  V1_FIELDS[0]!,
  V1_FIELDS[1]!,
  value("due_date", "date", "2025-11-13", "Due Date: 2025-11-13"),
  V1_FIELDS[3]!,
  value("total_amount", "money", "6126.45", "Total Due: $6,126.45"),
];
// Fixture trap: the market report does not state a median household income.
const MEDIAN_INCOME_GAP: FieldSeed = {
  field: "median_household_income",
  fieldType: "money",
  value: null,
  evidence: null,
  gapReason: "not_found",
};
const VACANCY_RATE = value(
  "vacancy_rate",
  "percent",
  "4.2",
  "The overall vacancy rate declined to 4.2%",
);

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

function counts(c: Partial<Omit<ProgressDto, "versionNo" | "status">>) {
  const filled = { pending: 0, approved: 0, corrected: 0, carriedOver: 0, ...c };
  return {
    ...filled,
    total: filled.pending + filled.approved + filled.corrected + filled.carriedOver,
  };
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
        sourceText: seed.value,
        currency: seed.fieldType === "money" && seed.value !== null ? "USD" : null,
        evidence: seed.evidence,
        evidenceStart: seed.evidence === null ? null : start,
        evidenceEnd: seed.evidence === null ? null : start + seed.evidence.length,
        gapReason: seed.gapReason ?? null,
      },
    });
    ids[seed.field] = row.id;
  }
  return ids;
}

// A document whose only version is extracted with the given values.
async function extractedDocument(
  type: string,
  text: string,
  fields: FieldSeed[],
): Promise<{ documentId: string; ids: Record<string, string> }> {
  const documentId = await seedDocument(prisma, {
    type,
    versions: [{ versionNo: 1, status: "extracted", parsedText: text }],
  });
  return { documentId, ids: await seedValues(documentId, 1, text, fields) };
}

// Through the real review endpoint, as a reviewer would.
async function approve(valueId: string): Promise<void> {
  const res = await request(app).post(`/values/${valueId}/review`).send({ action: "approve" });
  expect(res.status).toBe(201);
}

async function correct(valueId: string, correctedValue: string): Promise<void> {
  const body: Record<string, string> = { action: "correct", correctedValue };
  const field = await prisma.extractedValue.findUniqueOrThrow({ where: { id: valueId } });
  if (field.fieldType === "money") body.correctedCurrency = "USD";
  const res = await request(app).post(`/values/${valueId}/review`).send(body);
  expect(res.status).toBe(201);
}

// Reviews the worker writes directly (carry-over) or that the test needs to order precisely.
function insertReview(
  valueId: string,
  action: ReviewAction,
  { carriedFromReviewId = null as string | null, createdAt = undefined as Date | undefined } = {},
) {
  return prisma.review.create({
    data: {
      valueId,
      action,
      correctedValue: action === "correct" ? "INV-CORRECTED" : null,
      carriedFromReviewId,
      createdAt,
    },
  });
}

async function getProgress(documentId: string): Promise<ProgressDto> {
  const res = await request(app).get(`/documents/${documentId}/progress`);
  expect(res.status).toBe(200);
  return res.body as ProgressDto;
}

// Invoice v1 fully reviewed (3 approved, 2 corrected), then v2 extracted with the three unchanged
// values' reviews carried over and the two changed ones (due_date, total_amount) pending, as the
// worker's carry-over leaves them.
async function invoiceWithCarryOver() {
  const documentId = await seedDocument(prisma, {
    type: "invoice",
    versions: [
      { versionNo: 1, status: "extracted", parsedText: INVOICE_V1 },
      { versionNo: 2, status: "extracted", parsedText: INVOICE_V2 },
    ],
  });
  const v1 = await seedValues(documentId, 1, INVOICE_V1, V1_FIELDS);
  const v1Reviews: Record<string, string> = {};
  for (const field of ["invoice_number", "issue_date", "due_date"]) {
    v1Reviews[field] = (await insertReview(v1[field]!, "approve")).id;
  }
  for (const field of ["vendor_name", "total_amount"]) {
    v1Reviews[field] = (await insertReview(v1[field]!, "correct")).id;
  }
  const v2 = await seedValues(documentId, 2, INVOICE_V2, V2_FIELDS);
  // invoice_number was approved in v1, vendor_name corrected: both carry over.
  for (const field of ["invoice_number", "issue_date", "vendor_name"]) {
    const carried = await prisma.review.findUniqueOrThrow({ where: { id: v1Reviews[field] } });
    await insertReview(v2[field]!, carried.action, { carriedFromReviewId: carried.id });
  }
  return { documentId, v1, v2 };
}

// --- GET /documents/:id/progress -------------------------------------------------------------

describe("GET /documents/:id/progress — counts per state", () => {
  it("counts every value of a freshly extracted version as pending", async () => {
    const { documentId } = await extractedDocument("invoice", INVOICE_V1, V1_FIELDS);

    expect(await getProgress(documentId)).toStrictEqual({
      versionNo: 1,
      status: "extracted",
      ...counts({ pending: 5 }),
    });
  });

  it("counts approved, corrected and still-pending values in their own buckets", async () => {
    const { documentId, ids } = await extractedDocument("invoice", INVOICE_V1, V1_FIELDS);

    await approve(ids.invoice_number!);
    await approve(ids.issue_date!);
    await correct(ids.total_amount!, "5320.29");

    expect(await getProgress(documentId)).toStrictEqual({
      versionNo: 1,
      status: "extracted",
      ...counts({ pending: 2, approved: 2, corrected: 1 }),
    });
  });

  it("counts a value reviewed several times once", async () => {
    const { documentId, ids } = await extractedDocument("invoice", INVOICE_V1, V1_FIELDS);

    await approve(ids.invoice_number!);
    await approve(ids.invoice_number!);
    await approve(ids.invoice_number!);

    expect(await getProgress(documentId)).toMatchObject(counts({ pending: 4, approved: 1 }));
  });
});

describe("GET /documents/:id/progress — gaps", () => {
  it("counts an unreviewed gap as pending, never leaves it out", async () => {
    const { documentId } = await extractedDocument("market_report", REPORT, [
      VACANCY_RATE,
      MEDIAN_INCOME_GAP,
    ]);

    expect(await getProgress(documentId)).toMatchObject(counts({ pending: 2 }));
  });

  it("counts a gap confirmed absent as approved and a filled-in gap as corrected", async () => {
    const { documentId, ids } = await extractedDocument("market_report", REPORT, [
      VACANCY_RATE,
      MEDIAN_INCOME_GAP,
      { ...MEDIAN_INCOME_GAP, field: "average_rent_1br" },
    ]);

    await approve(ids.median_household_income!);
    await correct(ids.average_rent_1br!, "1985.00");

    expect(await getProgress(documentId)).toMatchObject(
      counts({ pending: 1, approved: 1, corrected: 1 }),
    );
  });
});

describe("GET /documents/:id/progress — the latest review decides", () => {
  it("moves a value from approved to corrected when it is re-reviewed", async () => {
    const { documentId, ids } = await extractedDocument("invoice", INVOICE_V1, V1_FIELDS);
    await approve(ids.due_date!);
    expect(await getProgress(documentId)).toMatchObject(counts({ pending: 4, approved: 1 }));

    await correct(ids.due_date!, "2025-10-15");

    expect(await getProgress(documentId)).toMatchObject(counts({ pending: 4, corrected: 1 }));
  });

  it("moves a value from corrected back to approved when it is re-reviewed", async () => {
    const { documentId, ids } = await extractedDocument("invoice", INVOICE_V1, V1_FIELDS);
    await correct(ids.due_date!, "2025-10-15");

    await approve(ids.due_date!);

    expect(await getProgress(documentId)).toMatchObject(counts({ pending: 4, approved: 1 }));
  });

  it("orders reviews by insertion (seq), not by their timestamps", async () => {
    const { documentId, ids } = await extractedDocument("invoice", INVOICE_V1, V1_FIELDS);
    // Written second, but stamped earlier (e.g. clock skew, or both in the same millisecond).
    await insertReview(ids.invoice_number!, "correct", {
      createdAt: new Date("2026-01-01T00:00:01Z"),
    });
    await insertReview(ids.invoice_number!, "approve", {
      createdAt: new Date("2026-01-01T00:00:00Z"),
    });

    expect(await getProgress(documentId)).toMatchObject(counts({ pending: 4, approved: 1 }));
  });
});

describe("GET /documents/:id/progress — carry-over", () => {
  it("counts the invoice v2 fixture as 3 carried over and exactly the 2 changed values pending", async () => {
    const { documentId } = await invoiceWithCarryOver();

    expect(await getProgress(documentId)).toStrictEqual({
      versionNo: 2,
      status: "extracted",
      ...counts({ pending: 2, carriedOver: 3 }),
    });
  });

  it("counts a carried correction as carried over, not as corrected", async () => {
    const { documentId } = await invoiceWithCarryOver();

    const progress = await getProgress(documentId);

    // vendor_name's carried review is a correction; v2 has no reviews of its own yet.
    expect(progress.corrected).toBe(0);
    expect(progress.approved).toBe(0);
    expect(progress.carriedOver).toBe(3);
  });

  it("moves a carried-over value to approved once the reviewer reviews it in the new version", async () => {
    const { documentId, v2 } = await invoiceWithCarryOver();

    await approve(v2.invoice_number!);
    await correct(v2.total_amount!, "6126.54");

    expect(await getProgress(documentId)).toMatchObject(
      counts({ pending: 1, approved: 1, corrected: 1, carriedOver: 2 }),
    );
  });
});

describe("GET /documents/:id/progress — current version only", () => {
  it("does not count the previous version's values or reviews", async () => {
    const { documentId, v2 } = await invoiceWithCarryOver();
    // Five reviewed v1 values plus five v2 values: only v2's five count.

    await approve(v2.due_date!);

    expect(await getProgress(documentId)).toStrictEqual({
      versionNo: 2,
      status: "extracted",
      ...counts({ pending: 1, approved: 1, carriedOver: 3 }),
    });
  });

  it.each<VersionStatus>(["queued", "extracting", "failed", "superseded"])(
    "is all zero with status %s while the current version is not extracted, even if v1 was reviewed",
    async (status) => {
      const documentId = await seedDocument(prisma, {
        type: "invoice",
        versions: [
          { versionNo: 1, status: "extracted", parsedText: INVOICE_V1 },
          { versionNo: 2, status },
        ],
      });
      const v1 = await seedValues(documentId, 1, INVOICE_V1, V1_FIELDS);
      await insertReview(v1.invoice_number!, "approve");

      expect(await getProgress(documentId)).toStrictEqual({
        versionNo: 2,
        status,
        ...counts({}),
      });
    },
  );

  it("is all zero with status queued for a just-uploaded document", async () => {
    const documentId = await seedDocument(prisma, { versions: [{ versionNo: 1 }] });

    expect(await getProgress(documentId)).toStrictEqual({
      versionNo: 1,
      status: "queued",
      ...counts({}),
    });
  });

  it("does not count another document's values", async () => {
    const { documentId } = await extractedDocument("invoice", INVOICE_V1, V1_FIELDS.slice(0, 2));
    const other = await extractedDocument("invoice", INVOICE_V1, V1_FIELDS);
    await approve(other.ids.invoice_number!);

    expect(await getProgress(documentId)).toMatchObject(counts({ pending: 2 }));
  });
});

describe("GET /documents/:id/progress — not found", () => {
  it("returns 404 NOT_FOUND for an unknown document", async () => {
    const res = await request(app).get("/documents/doc-missing/progress");

    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ error: { code: "NOT_FOUND" } });
  });
});

// --- GET /documents ---------------------------------------------------------------------------

describe("GET /documents — progress", () => {
  it("gives each document the same counts as its progress endpoint", async () => {
    const reviewed = await extractedDocument("invoice", INVOICE_V1, V1_FIELDS);
    await approve(reviewed.ids.invoice_number!);
    await correct(reviewed.ids.total_amount!, "5320.29");
    const withGap = await extractedDocument("market_report", REPORT, [
      VACANCY_RATE,
      MEDIAN_INCOME_GAP,
    ]);
    await approve(withGap.ids.median_household_income!);
    const { documentId: carried } = await invoiceWithCarryOver();
    const queued = await seedDocument(prisma, { versions: [{ versionNo: 1 }] });

    const res = await request(app).get("/documents");

    expect(res.status).toBe(200);
    const list = res.body as DocumentSummaryDto[];
    const ids = [reviewed.documentId, withGap.documentId, carried, queued];
    expect(list.map(({ id }) => id).sort()).toEqual([...ids].sort());
    for (const summary of list) {
      const { versionNo, status, ...progress } = await getProgress(summary.id);
      expect(summary).toMatchObject({ currentVersion: versionNo, status });
      expect(summary.progress).toStrictEqual(progress);
    }
    // Guard against both sides being trivially zero.
    const byId = new Map(list.map((d) => [d.id, d.progress]));
    expect(byId.get(reviewed.documentId)).toStrictEqual(
      counts({ pending: 3, approved: 1, corrected: 1 }),
    );
    expect(byId.get(withGap.documentId)).toStrictEqual(counts({ pending: 1, approved: 1 }));
    expect(byId.get(carried)).toStrictEqual(counts({ pending: 2, carriedOver: 3 }));
    expect(byId.get(queued)).toStrictEqual(counts({}));
  });
});

describe("GET /documents — progress lookup cost", () => {
  let logged: PrismaClient<{ log: [{ emit: "event"; level: "query" }] }>;
  let loggedApp: Express;
  let queries = 0;

  beforeAll(() => {
    logged = new PrismaClient({
      datasourceUrl: inject("databaseUrl"),
      log: [{ emit: "event", level: "query" }],
    });
    logged.$on("query", () => {
      queries += 1;
    });
    loggedApp = buildApp(logged);
  });

  afterAll(async () => {
    await logged.$disconnect();
  });

  async function queriesForList(): Promise<number> {
    queries = 0;
    const res = await request(loggedApp).get("/documents");
    expect(res.status).toBe(200);
    return queries;
  }

  async function reviewedInvoice(): Promise<void> {
    const { ids } = await extractedDocument("invoice", INVOICE_V1, V1_FIELDS);
    await insertReview(ids.invoice_number!, "approve");
  }

  it("issues the same number of queries for 10 documents as for 1", async () => {
    await reviewedInvoice();
    // Warm the connection so connecting isn't counted in only one measurement.
    await queriesForList();
    const forOne = await queriesForList();

    for (let i = 0; i < 9; i++) await reviewedInvoice();
    const forTen = await queriesForList();

    const res = await request(loggedApp).get("/documents");
    expect(res.body).toHaveLength(10);
    expect(forOne).toBeGreaterThan(0);
    expect(forTen).toBe(forOne);
  });
});
