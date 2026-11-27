export interface Span {
  id: string;
  start: number | null;
  end: number | null;
}

export interface Segment {
  text: string;
  // Ids of every span covering this segment; empty for plain text.
  ids: string[];
}

// Splits the text at every span boundary so overlapping quotes (two fields quoting the same
// line) both stay highlighted. Spans without offsets (gaps) or outside the text are ignored.
export function segment(text: string, spans: readonly Span[]): Segment[] {
  const valid = spans.filter(
    (s): s is Span & { start: number; end: number } =>
      s.start !== null && s.end !== null && s.start >= 0 && s.end <= text.length && s.start < s.end,
  );
  const cuts = [...new Set([0, text.length, ...valid.flatMap((s) => [s.start, s.end])])].sort(
    (a, b) => a - b,
  );

  const segments: Segment[] = [];
  for (let i = 0; i < cuts.length - 1; i++) {
    const from = cuts[i]!;
    const to = cuts[i + 1]!;
    const ids = valid.filter((s) => s.start <= from && s.end >= to).map((s) => s.id);
    const last = segments.at(-1);
    // Adjacent pieces covered by the same spans render as one element.
    if (last && sameIds(last.ids, ids)) last.text += text.slice(from, to);
    else segments.push({ text: text.slice(from, to), ids });
  }
  return segments;
}

function sameIds(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((id, i) => id === b[i]);
}
