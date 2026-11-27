import { randomUUID } from "node:crypto";
import type { PrismaClient, VersionStatus } from "@lomi/db";
import { fixturePdf } from "@lomi/testing";
import type { Extractor, LlmExtraction } from "../../src/extraction/llm.js";

// Stand-in for the LLM where a test is about claims, leases or recovery rather than values:
// returns no fields, so every expected field becomes a not_returned gap.
export const noFieldsExtractor: Extractor = {
  extract: async () => ({
    model: "fake-model",
    prompt: "fake prompt",
    rawResponse: {},
    output: { fields: [] },
  }),
};

// One field as the LLM returns it under the structured-output schema.
export interface Answer {
  field: string;
  value: string | null;
  source_text: string | null;
  currency: string | null;
  evidence: string | null;
  not_found_reason: string | null;
}

function found(
  field: string,
  value: string,
  source_text: string,
  evidence: string,
  currency: string | null = null,
): Answer {
  return { field, value, source_text, currency, evidence, not_found_reason: null };
}

// Correct answers for fixtures/documents/invoice-001.pdf, quoted from its real parsed text.
export function invoiceAnswers(): Answer[] {
  return [
    found("invoice_number", "INV-2025-0847", "INV-2025-0847", "Invoice Number: INV-2025-0847"),
    found("issue_date", "2025-09-14", "2025-09-14", "Issue Date: 2025-09-14"),
    found("due_date", "2025-10-14", "2025-10-14", "Due Date: 2025-10-14"),
    found(
      "vendor_name",
      "MERIDIAN OFFICE SUPPLIES LLC",
      "MERIDIAN OFFICE SUPPLIES LLC",
      "MERIDIAN OFFICE SUPPLIES LLC",
    ),
    found("total_amount", "5230.29", "$5,230.29", "Total Due: $5,230.29", "USD"),
  ];
}

// Correct answers for fixtures/documents/invoice-001.v2.pdf: due_date and total_amount changed,
// the other three are printed exactly as in v1 (on lines that moved).
export function invoiceV2Answers(): Answer[] {
  return withAnswer(
    withAnswer(invoiceAnswers(), "due_date", {
      value: "2025-11-13",
      source_text: "2025-11-13",
      evidence: "Due Date: 2025-11-13",
    }),
    "total_amount",
    { value: "6126.45", source_text: "$6,126.45", evidence: "Total Due: $6,126.45" },
  );
}

// Correct answers for lease-excerpt-001.pdf. The rent and term quotes cross a line break in
// the parsed text, quoted here with a single space as an LLM would.
export function leaseAnswers(): Answer[] {
  return [
    found(
      "tenant_name",
      "Dana Okafor",
      "Dana Okafor",
      'Residential LP ("Landlord") and Dana Okafor ("Tenant").',
    ),
    found(
      "monthly_rent",
      "2350.00",
      "$2,350.00",
      "Tenant shall pay Landlord monthly rent of $2,350.00, due on the first day of each calendar month.",
      "USD",
    ),
    found(
      "security_deposit",
      "3525.00",
      "$3,525.00",
      "deposit with Landlord the sum of $3,525.00 as a security deposit,",
      "USD",
    ),
    found(
      "lease_start",
      "2025-03-01",
      "March 1, 2025",
      "months, commencing on March 1, 2025 and ending on February 28, 2027,",
    ),
    found(
      "term_months",
      "24",
      "24",
      "The initial term of this Lease shall be twenty-four (24) months,",
    ),
  ];
}

// Correct answers for market-report-excerpt-001.pdf: median_household_income is not in the
// report, so a correct extraction reports it as not found.
export function marketReportAnswers(): Answer[] {
  return [
    found("report_quarter", "Q3 2025", "Q3 2025", "Reporting Period: Q3 2025"),
    found(
      "market_area",
      "Eastport-Harborview Submarket",
      "Eastport-Harborview Submarket",
      "Market Area: Eastport-Harborview Submarket",
    ),
    found("vacancy_rate", "4.2", "4.2%", "The overall vacancy rate declined to 4.2%"),
    found(
      "average_rent_1br",
      "1985",
      "$1,985",
      "Average asking rent for a one-bedroom unit reached $1,985 per month,",
      "USD",
    ),
    found("year_over_year_rent_growth", "3.8", "3.8%", "a year-over-year increase of 3.8%."),
    {
      field: "median_household_income",
      value: null,
      source_text: null,
      currency: null,
      evidence: null,
      not_found_reason: "The report does not state a median household income.",
    },
  ];
}

// Replaces one field's answer, e.g. to plant a hallucinated quote in an otherwise correct set.
export function withAnswer(answers: Answer[], field: string, patch: Partial<Answer>): Answer[] {
  return answers.map((answer) => (answer.field === field ? { ...answer, ...patch } : answer));
}

// A fake LLM returning canned output, shaped like a real response (prompt built from the text
// it was given, raw response holding the JSON as text). Keeps what it returned so tests can
// compare the stored attempt against it.
export function cannedExtractor(output: unknown, { model = "fake-claude" } = {}) {
  const returned: LlmExtraction[] = [];
  const extractor: Extractor = {
    extract: async (type, documentText) => {
      const result: LlmExtraction = {
        model,
        prompt: `Extract ${type} fields from:\n${documentText}`,
        rawResponse: {
          model,
          stop_reason: "end_turn",
          content: [{ type: "text", text: JSON.stringify(output) }],
        },
        output,
      };
      returned.push(result);
      return result;
    },
  };
  return { extractor, returned };
}

export function throwingExtractor(error: unknown): Extractor {
  return {
    extract: async () => {
      throw error;
    },
  };
}

export function getValues(prisma: PrismaClient, versionId: string) {
  return prisma.extractedValue.findMany({ where: { versionId }, orderBy: { field: "asc" } });
}

export interface VersionSeed {
  type?: string;
  status?: VersionStatus;
  attempts?: number;
  leaseExpiresAt?: Date | null;
  claimToken?: string | null;
  parsedText?: string | null;
  pdfFile?: string;
}

// A version as the API would leave it after upload (queued), or in any later state for
// tests that start mid-flight.
export async function seedVersion(prisma: PrismaClient, seed: VersionSeed = {}): Promise<string> {
  const document = await prisma.document.create({
    data: { id: `doc-${randomUUID()}`, type: seed.type ?? "invoice", title: "Test document" },
  });
  const { id } = await prisma.documentVersion.create({
    data: {
      documentId: document.id,
      versionNo: 1,
      pdf: fixturePdf(seed.pdfFile),
      status: seed.status,
      attempts: seed.attempts,
      leaseExpiresAt: seed.leaseExpiresAt,
      claimToken: seed.claimToken,
      parsedText: seed.parsedText,
    },
  });
  return id;
}

// A later version of an existing document, as an upload through the API would add it.
export async function seedNextVersion(
  prisma: PrismaClient,
  documentId: string,
  versionNo: number,
  seed: Pick<VersionSeed, "status" | "pdfFile"> = {},
): Promise<string> {
  const { id } = await prisma.documentVersion.create({
    data: {
      documentId,
      versionNo,
      pdf: fixturePdf(seed.pdfFile),
      status: seed.status,
    },
  });
  return id;
}

export function inThePast(): Date {
  return new Date(Date.now() - 60_000);
}

export function inTheFuture(): Date {
  return new Date(Date.now() + 60_000);
}

// Simulates the owning worker going silent (killed, paused) until its lease runs out.
export async function expireLease(prisma: PrismaClient, versionId: string): Promise<void> {
  await prisma.documentVersion.update({
    where: { id: versionId },
    data: { leaseExpiresAt: inThePast() },
  });
}

export function getVersion(prisma: PrismaClient, versionId: string) {
  return prisma.documentVersion.findUniqueOrThrow({ where: { id: versionId } });
}

export function getAttempts(prisma: PrismaClient, versionId: string) {
  return prisma.extractionAttempt.findMany({ where: { versionId } });
}

// A fake parser that blocks until the test decides how it ends: stands in for a slow
// parse/LLM call, or for a worker that is killed while one is in flight.
export function blockingParser() {
  let resolveStarted!: () => void;
  let resolveResult!: (text: string) => void;
  let rejectResult!: (err: Error) => void;
  const started = new Promise<void>((resolve) => (resolveStarted = resolve));
  const result = new Promise<string>((resolve, reject) => {
    resolveResult = resolve;
    rejectResult = reject;
  });
  return {
    parse: (_pdf: Uint8Array) => {
      resolveStarted();
      return result;
    },
    started,
    succeed: (text: string) => resolveResult(text),
    fail: (err: Error) => rejectResult(err),
  };
}
