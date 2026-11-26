import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DocumentType, FIELDS } from "../src/fields.js";

const fixturePath = fileURLToPath(
  new URL("../../../fixtures/expected-fields.json", import.meta.url),
);
const expected = JSON.parse(readFileSync(fixturePath, "utf8")) as Record<string, unknown>;

describe("field definitions", () => {
  it("match fixtures/expected-fields.json exactly", () => {
    expect(FIELDS).toEqual(expected);
  });

  it("cover every document type in the fixtures", () => {
    expect(Object.values(DocumentType).sort()).toEqual(Object.keys(expected).sort());
  });
});
