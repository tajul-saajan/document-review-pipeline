import { useEffect, useMemo, useRef } from "react";
import { type Span, segment } from "../lib/highlight";

// The version's parsed text with every evidence quote highlighted; the active one is scrolled
// into view so the reviewer sees the quote in its surrounding context.
export function DocumentText({
  text,
  spans,
  activeId,
  onSelect,
}: {
  text: string;
  spans: readonly Span[];
  activeId: string | null;
  onSelect: (id: string) => void;
}) {
  const segments = useMemo(() => segment(text, spans), [text, spans]);
  const container = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!activeId) return;
    container.current
      ?.querySelector("mark.active")
      ?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [activeId]);

  return (
    <div className="document-text" ref={container}>
      {segments.map((s, i) =>
        s.ids.length === 0 ? (
          <span key={i}>{s.text}</span>
        ) : (
          <mark
            key={i}
            className={activeId && s.ids.includes(activeId) ? "active" : undefined}
            onClick={() => onSelect(s.ids[0]!)}
          >
            {s.text}
          </mark>
        ),
      )}
    </div>
  );
}
