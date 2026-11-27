import { DocumentType } from "@lomi/core";
import { type FormEvent, useRef, useState } from "react";
import { DOCUMENT_TYPE_LABELS } from "../lib/labels";

// One form for both a new document (choose a type) and a new version of an existing one.
// The upload returns as soon as the PDF is stored; extraction status then arrives by polling.
export function UploadForm({
  label,
  withType,
  busy,
  error,
  onUpload,
}: {
  label: string;
  withType: boolean;
  busy: boolean;
  error: string | null;
  onUpload: (input: { file: File; type: string }) => Promise<unknown>;
}) {
  const [file, setFile] = useState<File | null>(null);
  const [type, setType] = useState<string>(DocumentType.Invoice);
  const input = useRef<HTMLInputElement>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!file) return;
    try {
      await onUpload({ file, type });
      setFile(null);
      if (input.current) input.current.value = "";
    } catch {
      // Shown through `error`; the file stays selected so the user can try again.
    }
  };

  return (
    <form className="upload-form" onSubmit={submit}>
      {withType && (
        <select aria-label="Document type" value={type} onChange={(e) => setType(e.target.value)}>
          {Object.values(DocumentType).map((t) => (
            <option key={t} value={t}>
              {DOCUMENT_TYPE_LABELS[t]}
            </option>
          ))}
        </select>
      )}
      <input
        ref={input}
        type="file"
        accept="application/pdf,.pdf"
        aria-label="PDF file"
        onChange={(e) => setFile(e.target.files?.[0] ?? null)}
      />
      <button type="submit" disabled={!file || busy}>
        {busy ? "Uploading…" : label}
      </button>
      {error && <span className="error">{error}</span>}
    </form>
  );
}
