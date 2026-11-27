export interface EvidenceMatch {
  start: number;
  end: number;
  // The document's own text at [start, end): stored instead of the LLM's quote, so evidence is
  // always real document text even when the quote differed in whitespace or quote style.
  text: string;
}

const QUOTE_LIKE: Record<string, string> = {
  "‘": "'",
  "’": "'",
  "“": '"',
  "”": '"',
  "–": "-",
  "—": "-",
};

interface Normalized {
  text: string;
  // origin[i] = index in the original string of normalized character i.
  origin: number[];
}

// PDF text breaks lines mid-phrase and LLMs re-flow whitespace and quote styles when quoting,
// so both sides are compared with whitespace runs collapsed and typographic quotes/dashes
// unified. Case and every other character must match exactly: anything looser would let a
// re-cased or paraphrased quote pass as verbatim.
function normalize(input: string): Normalized {
  let text = "";
  const origin: number[] = [];
  let pendingSpace = -1;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (/\s/.test(ch)) {
      if (pendingSpace === -1) pendingSpace = i;
      continue;
    }
    if (pendingSpace !== -1) {
      if (text.length > 0) {
        text += " ";
        origin.push(pendingSpace);
      }
      pendingSpace = -1;
    }
    text += QUOTE_LIKE[ch] ?? ch;
    origin.push(i);
  }
  return { text, origin };
}

export function findEvidence(documentText: string, quote: string): EvidenceMatch | null {
  const needle = normalize(quote).text;
  if (needle.length === 0) return null;

  const haystack = normalize(documentText);
  const at = haystack.text.indexOf(needle);
  if (at === -1) return null;

  const start = haystack.origin[at]!;
  const end = haystack.origin[at + needle.length - 1]! + 1;
  return { start, end, text: documentText.slice(start, end) };
}

export function containsEvidence(documentText: string, quote: string): boolean {
  return findEvidence(documentText, quote) !== null;
}
