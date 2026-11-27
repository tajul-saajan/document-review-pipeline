import type { ReviewState, VersionStatus } from "@lomi/core";
import { STATE_LABELS, STATUS_LABELS } from "../lib/labels";

export function StatusBadge({ status }: { status: VersionStatus }) {
  return <span className={`badge status-${status}`}>{STATUS_LABELS[status]}</span>;
}

export function StateBadge({ state }: { state: ReviewState }) {
  return <span className={`badge state-${state}`}>{STATE_LABELS[state]}</span>;
}
