import type { PreviousValueDto, ReviewDto, ReviewRequestDto, ValueDto } from "@lomi/contracts";
import { useState } from "react";
import {
  displayValue,
  fieldLabel,
  GAP_LABELS,
  hasChanged,
  isConfirmedMissing,
} from "../lib/labels";
import { ReviewForm } from "./ReviewForm";
import { StateBadge } from "./StatusBadge";

export function ValueCard({
  value,
  readOnly,
  active,
  busy,
  error,
  onSelect,
  onReview,
}: {
  value: ValueDto;
  readOnly: boolean;
  active: boolean;
  busy: boolean;
  error: string | null;
  onSelect: () => void;
  onReview: (request: ReviewRequestDto) => void;
}) {
  const [correcting, setCorrecting] = useState(false);
  const isGap = value.value === null;
  const confirmedMissing = isConfirmedMissing(value);
  const pending = value.reviewState === "pending";
  const reason = value.gapReason ? GAP_LABELS[value.gapReason] : "gap";
  const changed = hasChanged(value, value.previous);
  const printed = displayValue(value);
  const canonical = value.currency ? `${value.value} ${value.currency}` : value.value;

  const submit = (request: ReviewRequestDto) => {
    onReview(request);
    setCorrecting(false);
  };

  return (
    <article
      className={`value-card state-${value.reviewState}${active ? " active" : ""}`}
      onClick={onSelect}
    >
      <div className="value-head">
        <span className="field-name">{fieldLabel(value.field)}</span>
        {confirmedMissing ? (
          <span className="badge state-approved">Confirmed missing</span>
        ) : (
          <StateBadge state={value.reviewState} />
        )}
      </div>

      {isGap ? (
        // Settled once confirmed: no longer styled as something needing attention, but the
        // extraction's reason stays visible.
        <div className={`gap${confirmedMissing ? " settled" : ""}`}>
          <strong>
            {confirmedMissing
              ? "Not in the document — confirmed by reviewer"
              : `No value — ${reason}`}
          </strong>
          <div className="muted">
            {confirmedMissing && `${reason}. `}
            {value.gapDetail}
          </div>
        </div>
      ) : (
        <div className="value-body">
          <div>
            <div className="value-main">{printed}</div>
            {canonical !== printed && <div className="value-canonical">stored as {canonical}</div>}
          </div>
          <blockquote className="quote">{value.evidence}</blockquote>
        </div>
      )}

      {value.review && <ReviewNote review={value.review} />}

      {value.previous && (changed || value.reviewState === "pending") && (
        <Previous previous={value.previous} changed={changed} />
      )}

      {error && <p className="error">{error}</p>}

      {!readOnly &&
        (correcting ? (
          <ReviewForm
            value={value}
            busy={busy}
            onSubmit={submit}
            onCancel={() => setCorrecting(false)}
          />
        ) : (
          <div className="actions" onClick={(e) => e.stopPropagation()}>
            {/* Approving a gap means "confirmed not in the document". Offered for every gap
                reason: when the model's reading failed validation, the reviewer still needs a way
                to settle it without inventing a value. */}
            {!confirmedMissing && (
              <button
                className={pending ? "primary" : undefined}
                disabled={busy}
                onClick={() => onReview({ action: "approve" })}
              >
                {isGap ? "Confirm not in document" : "Approve"}
              </button>
            )}
            <button disabled={busy} onClick={() => setCorrecting(true)}>
              {isGap ? "Enter value" : "Correct"}
            </button>
          </div>
        ))}
    </article>
  );
}

// The review in force. A correction sits beside the extracted value rather than replacing it:
// the extraction stays visible as what the model read.
function ReviewNote({ review }: { review: ReviewDto }) {
  const corrected = review.action === "correct";
  if (!corrected && !review.note && !review.carriedOver) return null;
  return (
    <div className={`annotation${review.carriedOver ? " carried" : ""}`}>
      {corrected && (
        <div>
          Corrected to{" "}
          <strong>
            {review.correctedValue}
            {review.correctedCurrency && ` ${review.correctedCurrency}`}
          </strong>
        </div>
      )}
      {review.carriedOver && (
        <div className="muted">
          {corrected ? "Correction" : "Approval"} carried over from the previous version — the quote
          and value are unchanged.
        </div>
      )}
      {review.note && <div>Note: {review.note}</div>}
    </div>
  );
}

function Previous({ previous, changed }: { previous: PreviousValueDto; changed: boolean }) {
  const was =
    previous.value === null
      ? `no value (${previous.gapReason ? GAP_LABELS[previous.gapReason] : "gap"})`
      : displayValue(previous);
  const review = previous.review
    ? previous.review.action === "correct"
      ? `corrected to ${previous.review.correctedValue}${previous.review.correctedCurrency ? ` ${previous.review.correctedCurrency}` : ""}`
      : isConfirmedMissing(previous)
        ? "confirmed not in document"
        : "approved"
    : "not reviewed";
  return (
    <div className={`previous${changed ? "" : " unchanged"}`}>
      {changed ? "Changed — was " : "Same as "}
      <strong>{was}</strong> in v{previous.versionNo} ({review})
    </div>
  );
}
