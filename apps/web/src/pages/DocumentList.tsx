import type { DocumentSummaryDto } from "@lomi/contracts";
import { VersionStatus } from "@lomi/core";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../api";
import { Progress } from "../components/Progress";
import { StatusBadge } from "../components/StatusBadge";
import { UploadForm } from "../components/UploadForm";
import { DOCUMENT_TYPE_LABELS, isInFlight } from "../lib/labels";
import { POLL_MS } from "../query";
import { documentPath, Link, navigate } from "../router";

// What needs the reviewer first: failures, then documents with values to review, then the rest.
function urgency(d: DocumentSummaryDto): number {
  if (d.status === VersionStatus.Failed) return 0;
  if (d.progress.pending > 0) return 1;
  if (isInFlight(d.status)) return 2;
  return 3;
}

export function DocumentList() {
  const queryClient = useQueryClient();
  const { data, error, isPending } = useQuery({
    queryKey: ["documents"],
    queryFn: api.listDocuments,
    refetchInterval: (query) =>
      query.state.data?.some((d) => isInFlight(d.status)) ? POLL_MS : false,
  });

  const upload = useMutation({
    mutationFn: ({ file, type }: { file: File; type: string }) =>
      api.uploadDocument({ file, type }),
    onSuccess: async (created) => {
      await queryClient.invalidateQueries({ queryKey: ["documents"] });
      navigate(documentPath(created.id));
    },
  });

  if (isPending) return <p className="muted">Loading…</p>;
  if (error) return <p className="error">{error.message}</p>;

  const documents = [...data].sort((a, b) => urgency(a) - urgency(b));
  return (
    <section>
      <h1>Documents</h1>
      <div className="panel">
        <UploadForm
          label="Upload document"
          withType
          busy={upload.isPending}
          error={upload.error?.message ?? null}
          onUpload={upload.mutateAsync}
        />
      </div>
      {documents.length === 0 ? (
        <p className="muted">No documents yet.</p>
      ) : (
        <table className="documents">
          <thead>
            <tr>
              <th>Document</th>
              <th>Type</th>
              <th>Version</th>
              <th>Status</th>
              <th>Review progress</th>
            </tr>
          </thead>
          <tbody>
            {documents.map((d) => (
              <tr key={d.id}>
                <td>
                  <Link to={documentPath(d.id)}>{d.title}</Link>
                </td>
                <td>{DOCUMENT_TYPE_LABELS[d.type]}</td>
                <td>v{d.currentVersion}</td>
                <td>
                  <StatusBadge status={d.status} />
                </td>
                <td>
                  <Progress progress={d.progress} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
