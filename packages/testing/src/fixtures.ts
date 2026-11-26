import { readFileSync } from "node:fs";
import path from "node:path";

const fixturesDir = path.resolve(import.meta.dirname, "../../../fixtures/documents");

export function fixturePdf(file = "invoice-001.pdf"): Uint8Array<ArrayBuffer> {
  return new Uint8Array(readFileSync(path.join(fixturesDir, file)));
}
