import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export type ParsedFixture =
  "invoice-001" | "invoice-001.v2" | "lease-excerpt-001" | "market-report-excerpt-001";

// Real unpdf output for fixtures/documents/*.pdf (see fixtures/README.md).
export function parsedText(name: ParsedFixture): string {
  return readFileSync(fileURLToPath(new URL(`./fixtures/${name}.txt`, import.meta.url)), "utf8");
}
