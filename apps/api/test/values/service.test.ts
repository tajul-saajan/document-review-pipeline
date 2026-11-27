import type { ReviewRequestDto } from "@lomi/contracts";
import type { FieldType } from "@lomi/core";
import type { Review } from "@lomi/db";
import { ZodError } from "zod";
import { describe, expect, it, vi } from "vitest";
import { HttpError } from "../../src/errors.js";
import type { NewReview, ValueRepository } from "../../src/values/repository.js";
import { ValueService } from "../../src/values/service.js";

// ValueService.review with a mocked repository: validation per field type, currency rules, and
// mapping of repository outcomes to 404 / 409 / the result DTO. The repository's own behaviour
// (transaction, lock, reviewability query) is covered in test/integration/review.test.ts.

const VALUE_ID = "6f1c1e9e-2c1a-4c1e-9d1e-0a0b0c0d0e0f";
const CREATED_AT = new Date("2026-11-27T10:00:00.000Z");

type CreateResult = Awaited<ReturnType<ValueRepository["createReview"]>>;

function storedReview(review: NewReview): Review {
  return {
    id: "a1b2c3d4-0000-4000-8000-000000000001",
    valueId: VALUE_ID,
    ...review,
    carriedFromReviewId: null,
    createdAt: CREATED_AT,
    seq: 1n,
  };
}

// A repository holding one value of the given type; createReview stores whatever it's given
// unless an outcome is forced.
function setup({
  fieldType = "string" as FieldType | null,
  outcome = "created" as CreateResult["outcome"],
} = {}) {
  const createReview = vi.fn(async (_valueId: string, review: NewReview): Promise<CreateResult> => {
    if (outcome === "created") return { outcome, review: storedReview(review) };
    return { outcome };
  });
  const repository = {
    findFieldType: vi.fn().mockResolvedValue(fieldType === null ? null : { fieldType }),
    createReview,
  } as unknown as ValueRepository;
  return { service: new ValueService(repository), createReview };
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  throw new Error("expected a rejection");
}

function issueFields(err: unknown): string[] {
  expect(err).toBeInstanceOf(ZodError);
  return (err as ZodError).issues.map((issue) => issue.path.join("."));
}

describe("ValueService.review — approve", () => {
  it("records an approval with no correction and returns state approved", async () => {
    const { service } = setup({ fieldType: "money" });

    const result = await service.review(VALUE_ID, { action: "approve", note: "ok" });

    expect(result).toStrictEqual({
      valueId: VALUE_ID,
      reviewState: "approved",
      review: {
        action: "approve",
        correctedValue: null,
        correctedCurrency: null,
        note: "ok",
        createdAt: CREATED_AT.toISOString(),
        carriedOver: false,
      },
    });
  });

  it("stores an absent note as null", async () => {
    const { service } = setup();

    const result = await service.review(VALUE_ID, { action: "approve" });

    expect(result.review.note).toBeNull();
  });
});

describe("ValueService.review — corrections in canonical form are accepted", () => {
  it.each<[FieldType, string, string | undefined]>([
    ["string", "Meridian Office Supplies LLC", undefined],
    ["date", "2025-10-15", undefined],
    ["date", "2024-02-29", undefined],
    ["money", "5230.30", "USD"],
    ["money", "78500", "EUR"],
    ["number", "24", undefined],
    ["number", "2.5", undefined],
    ["percent", "4.2", undefined],
    ["percent", "0", undefined],
  ])("%s %j (currency %j) → corrected", async (fieldType, correctedValue, correctedCurrency) => {
    const { service } = setup({ fieldType });

    const result = await service.review(VALUE_ID, {
      action: "correct",
      correctedValue,
      correctedCurrency,
    });

    expect(result).toMatchObject({
      reviewState: "corrected",
      review: {
        action: "correct",
        correctedValue,
        correctedCurrency: correctedCurrency ?? null,
        carriedOver: false,
      },
    });
  });
});

describe("ValueService.review — invalid corrections → 422 and nothing written", () => {
  it.each<[FieldType, string]>([
    ["string", "   "],
    ["date", "2025-02-29"],
    ["date", "2025-13-01"],
    ["date", "14/10/2025"],
    ["date", "March 1, 2025"],
    ["date", "2025-3-1"],
    ["money", "$5,230.29"],
    ["money", "5,230.29"],
    ["money", "5230."],
    ["money", ".5"],
    ["number", "24 months"],
    ["number", "1e3"],
    ["percent", "4.2%"],
    ["percent", "4,2"],
  ])("%s %j is rejected on correctedValue", async (fieldType, correctedValue) => {
    const { service, createReview } = setup({ fieldType });
    const request: ReviewRequestDto = { action: "correct", correctedValue };
    if (fieldType === "money") request.correctedCurrency = "USD";

    const err = await rejection(service.review(VALUE_ID, request));

    expect(issueFields(err)).toEqual(["correctedValue"]);
    expect(createReview).not.toHaveBeenCalled();
  });

  it.each([undefined, "", "usd", "Usd", "US", "USDT", "US$", "€"])(
    "money with currency %j is rejected on correctedCurrency",
    async (correctedCurrency) => {
      const { service, createReview } = setup({ fieldType: "money" });

      const err = await rejection(
        service.review(VALUE_ID, {
          action: "correct",
          correctedValue: "5230.30",
          correctedCurrency,
        }),
      );

      expect(issueFields(err)).toEqual(["correctedCurrency"]);
      expect(createReview).not.toHaveBeenCalled();
    },
  );

  it.each<[FieldType, string]>([
    ["string", "INV-2025-0848"],
    ["date", "2025-10-15"],
    ["number", "24"],
    ["percent", "4.2"],
  ])("a currency on a %s correction is rejected on correctedCurrency", async (fieldType, value) => {
    const { service, createReview } = setup({ fieldType });

    const err = await rejection(
      service.review(VALUE_ID, {
        action: "correct",
        correctedValue: value,
        correctedCurrency: "USD",
      }),
    );

    expect(issueFields(err)).toEqual(["correctedCurrency"]);
    expect(createReview).not.toHaveBeenCalled();
  });

  it("checks the value before the currency: both wrong → correctedValue", async () => {
    const { service } = setup({ fieldType: "money" });

    const err = await rejection(
      service.review(VALUE_ID, { action: "correct", correctedValue: "$5", correctedCurrency: "$" }),
    );

    expect(issueFields(err)).toEqual(["correctedValue"]);
  });
});

describe("ValueService.review — repository outcomes", () => {
  it("unknown value → 404 NOT_FOUND, nothing written", async () => {
    const { service, createReview } = setup({ fieldType: null });

    const err = await rejection(service.review(VALUE_ID, { action: "approve" }));

    expect(err).toBeInstanceOf(HttpError);
    expect(err).toMatchObject({ status: 404, code: "NOT_FOUND" });
    expect(createReview).not.toHaveBeenCalled();
  });

  it("unknown value is 404 even with a correction that would be invalid", async () => {
    const { service } = setup({ fieldType: null });

    const err = await rejection(
      service.review(VALUE_ID, { action: "correct", correctedValue: "not a date" }),
    );

    expect(err).toMatchObject({ status: 404, code: "NOT_FOUND" });
  });

  it("value gone by the time the review is written → 404 NOT_FOUND", async () => {
    const { service } = setup({ outcome: "not_found" });

    const err = await rejection(service.review(VALUE_ID, { action: "approve" }));

    expect(err).toMatchObject({ status: 404, code: "NOT_FOUND" });
  });

  it("value not on the current extracted version → 409 VALUE_NOT_REVIEWABLE", async () => {
    const { service } = setup({ outcome: "not_reviewable" });

    const err = await rejection(service.review(VALUE_ID, { action: "approve" }));

    expect(err).toBeInstanceOf(HttpError);
    expect(err).toMatchObject({ status: 409, code: "VALUE_NOT_REVIEWABLE" });
  });

  it("an invalid correction is 422 even when the value is not reviewable", async () => {
    const { service } = setup({ fieldType: "date", outcome: "not_reviewable" });

    const err = await rejection(
      service.review(VALUE_ID, { action: "correct", correctedValue: "14/10/2025" }),
    );

    expect(issueFields(err)).toEqual(["correctedValue"]);
  });
});
