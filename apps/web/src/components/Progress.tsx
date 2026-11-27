import type { ProgressCountsDto } from "@lomi/contracts";

// One stacked bar: the pending share is what the reviewer still owes.
export function Progress({ progress }: { progress: ProgressCountsDto }) {
  const { pending, approved, corrected, carriedOver, total } = progress;
  if (total === 0) return <span className="muted">—</span>;
  const pct = (n: number) => `${(n / total) * 100}%`;
  return (
    <div className="progress">
      <div className="progress-bar" aria-hidden>
        <span className="seg state-approved" style={{ width: pct(approved) }} />
        <span className="seg state-corrected" style={{ width: pct(corrected) }} />
        <span className="seg state-carried_over" style={{ width: pct(carriedOver) }} />
      </div>
      <span className="progress-text">
        {pending > 0 ? (
          <strong className="pending-count">{pending} to review</strong>
        ) : (
          "All reviewed"
        )}
        <span className="muted">
          {" "}
          · {approved} approved · {corrected} corrected · {carriedOver} carried over
        </span>
      </span>
    </div>
  );
}
