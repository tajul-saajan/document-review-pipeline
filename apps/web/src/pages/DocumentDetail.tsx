import type { DocumentDetailDto, ReviewRequestDto, ValueDto } from "@lomi/contracts";
import { countProgress, ReviewState, VersionStatus } from "@lomi/core";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useMemo, useState } from "react";
import { api } from "../api";
import { DocumentText } from "../components/DocumentText";
import { Progress } from "../components/Progress";
import { StatusBadge } from "../components/StatusBadge";
import { UploadForm } from "../components/UploadForm";
import { ValueCard } from "../components/ValueCard";
import { asSentence, DOCUMENT_TYPE_LABELS, isInFlight, STATUS_LABELS } from "../lib/labels";
import { POLL_MS } from "../query";
import { documentPath, Link, navigate } from "../router";

export function DocumentDetail({ id, version }: { id: string; version?: number }) {
  const queryClient = useQueryClient();
  const [activeId, setActiveId] = useState<string | null>(null);

  const { data, error, isPending } = useQuery({
    queryKey: ["document", id, version ?? "current"],
    queryFn: () => api.getDocument(id, version),
    // Keep refreshing while any version of this document is still being extracted, so a new
    // version's values (and its status) appear without a reload.
    refetchInterval: (query) =>
      query.state.data?.versions.some((v) => isInFlight(v.status)) ? POLL_MS : false,
  });

  const review = useMutation({
    mutationFn: ({ valueId, request }: { valueId: string; request: ReviewRequestDto }) =>
      api.review(valueId, request),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ["document", id] });
      void queryClient.invalidateQueries({ queryKey: ["documents"] });
    },
  });

  const refresh = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: ["document", id] }),
      queryClient.invalidateQueries({ queryKey: ["documents"] }),
    ]);

  const upload = useMutation({
    mutationFn: ({ file }: { file: File }) => api.uploadVersion(id, file),
    onSuccess: async () => {
      // The new version is the current one now; show it (it starts as queued).
      if (version) navigate(documentPath(id));
      await refresh();
    },
  });

  const retry = useMutation({ mutationFn: () => api.retry(id), onSuccess: refresh });

  const spans = useMemo(
    () =>
      (data?.values ?? []).map((v) => ({ id: v.id, start: v.evidenceStart, end: v.evidenceEnd })),
    [data],
  );

  if (isPending) return <p className="muted">Loading…</p>;
  if (error) return <p className="error">{error.message}</p>;

  const shown = data.version;
  const isCurrent = shown.versionNo === data.currentVersion;
  const readOnly = !isCurrent || shown.status !== VersionStatus.Extracted;
  const progress = countProgress(data.values.map((v) => v.reviewState));
  const needsReview = data.values.filter((v) => v.reviewState === ReviewState.Pending);
  const reviewed = data.values.filter((v) => v.reviewState !== ReviewState.Pending);

  const card = (value: ValueDto) => (
    <ValueCard
      key={value.id}
      value={value}
      readOnly={readOnly}
      active={value.id === activeId}
      busy={review.isPending && review.variables?.valueId === value.id}
      error={review.isError && review.variables?.valueId === value.id ? review.error.message : null}
      onSelect={() => setActiveId(value.id)}
      onReview={(request) => review.mutate({ valueId: value.id, request })}
    />
  );

  return (
    <section>
      <div className="panel detail-header">
        <div>
          <div className="muted">
            <Link to="/">Documents</Link> · {DOCUMENT_TYPE_LABELS[data.type]}
          </div>
          <h1>{data.title}</h1>
        </div>
        <div className="detail-meta">
          <VersionSwitcher data={data} />
          <StatusBadge status={shown.status} />
          {shown.status === VersionStatus.Extracted && <Progress progress={progress} />}
        </div>
      </div>

      <div className="panel">
        <UploadForm
          label="Upload new version"
          withType={false}
          busy={upload.isPending}
          error={upload.error?.message ?? null}
          onUpload={upload.mutateAsync}
        />
      </div>

      <VersionBanner
        data={data}
        retry={
          <>
            {" "}
            <button disabled={retry.isPending} onClick={() => retry.mutate()}>
              {retry.isPending ? "Retrying…" : "Retry extraction"}
            </button>
            {retry.error && <span className="error"> {retry.error.message}</span>}
          </>
        }
      />

      {shown.status === VersionStatus.Extracted && (
        <div className="columns">
          <div>
            {data.values.length > 0 && (
              <>
                <h2>Needs review ({needsReview.length})</h2>
                {needsReview.length === 0 ? (
                  <p className="muted">Nothing left to review in this version.</p>
                ) : (
                  needsReview.map(card)
                )}
                <h2>Reviewed ({reviewed.length})</h2>
                {reviewed.map(card)}
              </>
            )}
          </div>
          {shown.text !== null && (
            <DocumentText
              text={shown.text}
              spans={spans}
              activeId={activeId}
              onSelect={setActiveId}
            />
          )}
        </div>
      )}
    </section>
  );
}

function VersionSwitcher({ data }: { data: DocumentDetailDto }) {
  if (data.versions.length < 2) return <span>v{data.version.versionNo}</span>;
  return (
    <select
      aria-label="Version"
      value={data.version.versionNo}
      onChange={(e) => {
        const versionNo = Number(e.target.value);
        navigate(documentPath(data.id, versionNo === data.currentVersion ? undefined : versionNo));
      }}
    >
      {[...data.versions]
        .sort((a, b) => b.versionNo - a.versionNo)
        .map((v) => (
          <option key={v.versionNo} value={v.versionNo}>
            v{v.versionNo}
            {v.versionNo === data.currentVersion ? " (current)" : ""} — {STATUS_LABELS[v.status]}
          </option>
        ))}
    </select>
  );
}

// Explains why the shown version has no values to review, and where to look instead.
function VersionBanner({ data, retry }: { data: DocumentDetailDto; retry: ReactNode }) {
  const shown = data.version;
  const latestExtracted = data.versions
    .filter((v) => v.status === VersionStatus.Extracted && v.versionNo !== shown.versionNo)
    .sort((a, b) => b.versionNo - a.versionNo)[0];
  const fallback = latestExtracted && (
    <>
      {" "}
      <Link to={documentPath(data.id, latestExtracted.versionNo)}>
        View v{latestExtracted.versionNo}
      </Link>
    </>
  );

  if (shown.versionNo !== data.currentVersion) {
    const why =
      shown.status === VersionStatus.Superseded
        ? " It was superseded by a newer version before it was extracted."
        : shown.status === VersionStatus.Failed
          ? ` Its extraction failed: ${asSentence(shown.lastError ?? "unknown error")}`
          : "";
    return (
      <div className="banner info">
        Viewing v{shown.versionNo}, read-only.{why} Reviews happen on the current version.{" "}
        <Link to={documentPath(data.id)}>Go to v{data.currentVersion}</Link>
      </div>
    );
  }

  switch (shown.status) {
    case VersionStatus.Queued:
    case VersionStatus.Extracting:
      return (
        <div className="banner">
          v{shown.versionNo} is{" "}
          {shown.status === VersionStatus.Queued ? "queued" : "being extracted"}. Its values appear
          here when it finishes.{fallback}
        </div>
      );
    case VersionStatus.Failed:
      return (
        <div className="banner failed">
          Extraction of v{shown.versionNo} failed: {asSentence(shown.lastError ?? "unknown error")}
          {retry}
          {fallback}
        </div>
      );
    default:
      return null;
  }
}
