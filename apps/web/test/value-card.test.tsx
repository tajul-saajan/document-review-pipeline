// @vitest-environment jsdom
import type { ReviewDto, ValueDto } from "@lomi/contracts";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ValueCard } from "../src/components/ValueCard";

afterEach(cleanup);

// The market report's median household income: the field isn't in the document.
function gap(overrides: Partial<ValueDto> = {}): ValueDto {
  return {
    id: "value-1",
    field: "median_household_income",
    fieldType: "money",
    value: null,
    sourceText: null,
    currency: null,
    evidence: null,
    evidenceStart: null,
    evidenceEnd: null,
    gapReason: "not_found",
    gapDetail: "The document does not state a median household income figure.",
    reviewState: "pending",
    review: null,
    previous: null,
    ...overrides,
  };
}

const approval: ReviewDto = {
  action: "approve",
  correctedValue: null,
  correctedCurrency: null,
  note: null,
  createdAt: "2026-11-28T10:00:00.000Z",
  carriedOver: false,
};

function renderCard(value: ValueDto, { readOnly = false } = {}) {
  const onReview = vi.fn();
  render(
    <ValueCard
      value={value}
      readOnly={readOnly}
      active={false}
      busy={false}
      error={null}
      onSelect={() => {}}
      onReview={onReview}
    />,
  );
  return { onReview };
}

describe("reviewing a gap", () => {
  it("lets the reviewer confirm the field isn't in the document, sending an approve", () => {
    const { onReview } = renderCard(gap());

    expect(screen.getByText(/No value — Not found in the document/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Enter value" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Confirm not in document" }));

    expect(onReview).toHaveBeenCalledExactlyOnceWith({ action: "approve" });
  });

  it("offers the confirmation for gaps whose reading failed validation too", () => {
    renderCard(gap({ gapReason: "value_not_in_evidence", gapDetail: "Value not in its quote." }));

    expect(screen.getByRole("button", { name: "Confirm not in document" })).toBeTruthy();
  });

  it("shows a confirmed gap as settled, keeping the extraction's reason visible", () => {
    renderCard(gap({ reviewState: "approved", review: approval }));

    expect(screen.getByText("Confirmed missing")).toBeTruthy();
    expect(screen.getByText("Not in the document — confirmed by reviewer")).toBeTruthy();
    expect(screen.getByText(/Not found in the document\./)).toBeTruthy();
    expect(screen.queryByText("Needs review")).toBeNull();
    expect(screen.queryByRole("button", { name: "Confirm not in document" })).toBeNull();
    // Still correctable if the reviewer later finds the value.
    expect(screen.getByRole("button", { name: "Enter value" })).toBeTruthy();
  });

  it("offers no actions on a version that isn't the current one", () => {
    renderCard(gap(), { readOnly: true });

    expect(screen.queryByRole("button")).toBeNull();
  });

  it("on a new version, shows a gap confirmed in the previous one as back for review", () => {
    renderCard(
      gap({
        previous: {
          versionNo: 1,
          value: null,
          sourceText: null,
          currency: null,
          gapReason: "not_found",
          review: approval,
        },
      }),
    );

    expect(screen.getByText("Needs review")).toBeTruthy();
    expect(screen.getByText(/in v1 \(confirmed not in document\)/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Confirm not in document" })).toBeTruthy();
  });
});

describe("reviewing an extracted value", () => {
  it("keeps the plain Approve action", () => {
    const { onReview } = renderCard(
      gap({
        field: "vacancy_rate",
        fieldType: "percent",
        value: "4.2",
        sourceText: "4.2%",
        evidence: "The overall vacancy rate declined to 4.2%",
        gapReason: null,
        gapDetail: null,
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    expect(onReview).toHaveBeenCalledExactlyOnceWith({ action: "approve" });
    expect(screen.queryByRole("button", { name: "Confirm not in document" })).toBeNull();
  });
});
