import type { ReviewRequestDto, ValueDto } from "@lomi/contracts";
import { FieldType, isValidValue, VALUE_FORMATS } from "@lomi/core";
import { type FormEvent, useState } from "react";

// Corrections use the same canonical form as extracted values; the format check here is the
// API's own (from core), so the reviewer hears about a typo before submitting. The API still
// decides.
export function ReviewForm({
  value,
  busy,
  onSubmit,
  onCancel,
}: {
  value: ValueDto;
  busy: boolean;
  onSubmit: (request: ReviewRequestDto) => void;
  onCancel: () => void;
}) {
  const isMoney = value.fieldType === FieldType.Money;
  const [correctedValue, setCorrectedValue] = useState(value.value ?? "");
  const [currency, setCurrency] = useState(value.currency ?? "");
  const [note, setNote] = useState("");

  const valueOk = isValidValue(value.fieldType, correctedValue.trim());
  const currencyOk = !isMoney || /^[A-Z]{3}$/.test(currency.trim());

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!valueOk || !currencyOk) return;
    onSubmit({
      action: "correct",
      correctedValue: correctedValue.trim(),
      ...(isMoney && { correctedCurrency: currency.trim() }),
      ...(note.trim() && { note: note.trim() }),
    });
  };

  return (
    <form className="review-form" onSubmit={submit} onClick={(e) => e.stopPropagation()}>
      <div className="row">
        <input
          aria-label="Corrected value"
          value={correctedValue}
          onChange={(e) => setCorrectedValue(e.target.value)}
          placeholder={VALUE_FORMATS[value.fieldType]}
          autoFocus
        />
        {isMoney && (
          <input
            aria-label="Currency"
            value={currency}
            onChange={(e) => setCurrency(e.target.value.toUpperCase())}
            placeholder="USD"
            maxLength={3}
            style={{ flex: "0 0 70px" }}
          />
        )}
      </div>
      {correctedValue.trim() && !valueOk && (
        <span className="error">Expected {VALUE_FORMATS[value.fieldType]}.</span>
      )}
      {isMoney && currency.trim() && !currencyOk && (
        <span className="error">Currency must be a 3-letter ISO code, e.g. USD.</span>
      )}
      <textarea
        aria-label="Note"
        value={note}
        onChange={(e) => setNote(e.target.value)}
        placeholder="Note (optional)"
        rows={2}
        maxLength={1000}
      />
      <div className="actions">
        <button type="submit" className="primary" disabled={busy || !valueOk || !currencyOk}>
          Save correction
        </button>
        <button type="button" onClick={onCancel} disabled={busy}>
          Cancel
        </button>
      </div>
    </form>
  );
}
