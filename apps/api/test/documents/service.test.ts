import { describe, expect, it, vi } from "vitest";
import type { DocumentRepository } from "../../src/documents/repository.js";
import { DocumentService } from "../../src/documents/service.js";

type Row = Awaited<ReturnType<DocumentRepository["findAllWithLatestVersion"]>>[number];

function row(overrides: Partial<Row> = {}): Row {
  return {
    id: "doc-1",
    type: "invoice",
    title: "Invoice",
    createdAt: new Date("2026-01-01T00:00:00Z"),
    versions: [{ versionNo: 1, status: "queued" }],
    ...overrides,
  };
}

function serviceReturning(rows: Row[]): DocumentService {
  const repository = {
    findAllWithLatestVersion: vi.fn().mockResolvedValue(rows),
  } as unknown as DocumentRepository;
  return new DocumentService(repository, { enqueue: vi.fn().mockResolvedValue(true) });
}

describe("DocumentService.listDocuments", () => {
  it("maps a document to exactly the summary DTO fields", async () => {
    const service = serviceReturning([
      row({
        id: "lease-001",
        type: "lease",
        title: "Lease",
        versions: [{ versionNo: 4, status: "failed" }],
      }),
    ]);

    expect(await service.listDocuments()).toStrictEqual([
      { id: "lease-001", type: "lease", title: "Lease", currentVersion: 4, status: "failed" },
    ]);
  });

  it("skips documents without versions or with an unknown type and keeps the rest in order", async () => {
    const service = serviceReturning([
      row({ id: "a" }),
      row({ id: "no-versions", versions: [] }),
      row({ id: "unknown-type", type: "purchase_order" }),
      row({ id: "b", type: "market_report" }),
    ]);

    const result = await service.listDocuments();

    expect(result.map((d) => d.id)).toEqual(["a", "b"]);
  });
});
