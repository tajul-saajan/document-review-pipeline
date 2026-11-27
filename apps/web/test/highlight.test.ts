import { describe, expect, it } from "vitest";
import { segment } from "../src/lib/highlight";

const join = (segments: { text: string }[]) => segments.map((s) => s.text).join("");

describe("segment", () => {
  it("returns the whole text as one plain segment when nothing is quoted", () => {
    expect(segment("Total Due: $5", [])).toEqual([{ text: "Total Due: $5", ids: [] }]);
  });

  it("marks a quoted span and keeps the text around it", () => {
    const text = "Invoice Number: INV-1\nDue Date: 2025-10-14";
    const segments = segment(text, [{ id: "due", start: 22, end: text.length }]);
    expect(segments).toEqual([
      { text: "Invoice Number: INV-1\n", ids: [] },
      { text: "Due Date: 2025-10-14", ids: ["due"] },
    ]);
  });

  it("keeps both fields highlighted where two quotes overlap", () => {
    // Two fields quoting overlapping parts of one sentence (rent and growth in the report).
    const segments = segment("abcdefghij", [
      { id: "a", start: 0, end: 6 },
      { id: "b", start: 4, end: 10 },
    ]);
    expect(segments).toEqual([
      { text: "abcd", ids: ["a"] },
      { text: "ef", ids: ["a", "b"] },
      { text: "ghij", ids: ["b"] },
    ]);
  });

  it("keeps adjacent quotes separate so each can be selected", () => {
    const segments = segment("aaabbb", [
      { id: "a", start: 0, end: 3 },
      { id: "b", start: 3, end: 6 },
    ]);
    expect(segments).toEqual([
      { text: "aaa", ids: ["a"] },
      { text: "bbb", ids: ["b"] },
    ]);
  });

  it("ignores gaps (no offsets) and offsets that don't fit the text", () => {
    const text = "short";
    const segments = segment(text, [
      { id: "gap", start: null, end: null },
      { id: "past-end", start: 2, end: 99 },
      { id: "empty", start: 3, end: 3 },
    ]);
    expect(segments).toEqual([{ text, ids: [] }]);
  });

  it("never loses or reorders text", () => {
    const text = "The overall vacancy rate declined to 4.2%, down from 4.9%.";
    const segments = segment(text, [
      { id: "x", start: 4, end: 30 },
      { id: "y", start: 20, end: 41 },
      { id: "z", start: 50, end: 57 },
    ]);
    expect(join(segments)).toBe(text);
  });
});
