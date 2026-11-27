import { describe, expect, it, vi } from "vitest";
import type { DocumentRepository } from "../../src/documents/repository.js";
import { HttpError } from "../../src/errors.js";
import { DocumentService, type UploadInput } from "../../src/documents/service.js";
import type { JobQueue } from "../../src/queue.js";

type Row = Awaited<ReturnType<DocumentRepository["findAllWithLatestVersion"]>>[number];
type LatestReview = Awaited<ReturnType<DocumentRepository["findLatestReviews"]>>[number];

const NO_PROGRESS = { pending: 0, approved: 0, corrected: 0, carriedOver: 0, total: 0 };

function row(overrides: Partial<Row> = {}): Row {
  return {
    id: "doc-1",
    type: "invoice",
    title: "Invoice",
    createdAt: new Date("2026-01-01T00:00:00Z"),
    versions: [{ id: "version-1", versionNo: 1, status: "queued" }],
    ...overrides,
  };
}

function serviceReturning(rows: Row[], latestReviews: LatestReview[] = []): DocumentService {
  const repository = {
    findAllWithLatestVersion: vi.fn().mockResolvedValue(rows),
    findLatestReviews: vi.fn().mockResolvedValue(latestReviews),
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
        versions: [{ id: "version-4", versionNo: 4, status: "failed" }],
      }),
    ]);

    expect(await service.listDocuments()).toStrictEqual([
      {
        id: "lease-001",
        type: "lease",
        title: "Lease",
        currentVersion: 4,
        status: "failed",
        progress: NO_PROGRESS,
      },
    ]);
  });

  it("gives each document the counts of its own current version's values", async () => {
    const service = serviceReturning(
      [
        row({ id: "a", versions: [{ id: "version-a", versionNo: 1, status: "extracted" }] }),
        row({ id: "b", versions: [{ id: "version-b", versionNo: 2, status: "extracted" }] }),
      ],
      [
        { versionId: "version-a", action: null, carriedFromReviewId: null },
        { versionId: "version-a", action: "approve", carriedFromReviewId: null },
        { versionId: "version-b", action: "correct", carriedFromReviewId: null },
        { versionId: "version-b", action: "approve", carriedFromReviewId: "review-v1" },
        { versionId: "version-b", action: null, carriedFromReviewId: null },
      ],
    );

    const result = await service.listDocuments();

    expect(result.map(({ id, progress }) => ({ id, progress }))).toStrictEqual([
      { id: "a", progress: { pending: 1, approved: 1, corrected: 0, carriedOver: 0, total: 2 } },
      { id: "b", progress: { pending: 1, approved: 0, corrected: 1, carriedOver: 1, total: 3 } },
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

type CreatedVersion = Awaited<ReturnType<DocumentRepository["createWithFirstVersion"]>>;

const upload: UploadInput = {
  type: "invoice",
  title: "Meridian invoice",
  pdf: new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]),
};

const createdVersion: CreatedVersion = { id: "version-1", versionNo: 1, status: "queued" };

function uploadService(
  createWithFirstVersion: () => Promise<CreatedVersion>,
  enqueue: JobQueue["enqueue"] = vi.fn().mockResolvedValue(true),
) {
  const repository = { createWithFirstVersion: vi.fn(createWithFirstVersion) };
  const queue = { enqueue: vi.fn(enqueue) };
  const service = new DocumentService(repository as unknown as DocumentRepository, queue);
  return { service, repository, queue };
}

describe("DocumentService.uploadDocument", () => {
  it("returns a summary of the new document whose id is the one it stored", async () => {
    const { service, repository } = uploadService(async () => createdVersion);

    const result = await service.uploadDocument(upload);

    expect(result).toStrictEqual({
      id: expect.stringMatching(/^doc-[0-9a-f-]{36}$/),
      type: "invoice",
      title: "Meridian invoice",
      currentVersion: 1,
      status: "queued",
      progress: NO_PROGRESS,
    });
    expect(repository.createWithFirstVersion).toHaveBeenCalledWith(
      expect.objectContaining({ id: result.id, type: "invoice", title: "Meridian invoice" }),
    );
  });

  it("generates a new document id for every upload", async () => {
    const { service } = uploadService(async () => createdVersion);

    const first = await service.uploadDocument(upload);
    const second = await service.uploadDocument(upload);

    expect(first.id).not.toBe(second.id);
  });

  it("enqueues the new version only after the document has been stored", async () => {
    let commit!: (version: CreatedVersion) => void;
    const { service, queue } = uploadService(
      () => new Promise<CreatedVersion>((resolve) => (commit = resolve)),
    );

    const pending = service.uploadDocument(upload);
    await new Promise((resolve) => setImmediate(resolve));
    expect(queue.enqueue).not.toHaveBeenCalled();

    commit(createdVersion);
    await pending;
    expect(queue.enqueue).toHaveBeenCalledExactlyOnceWith("version-1");
  });

  it("does not enqueue anything when storing the document fails", async () => {
    const dbError = new Error("connection lost");
    const { service, queue } = uploadService(async () => {
      throw dbError;
    });

    await expect(service.uploadDocument(upload)).rejects.toBe(dbError);
    expect(queue.enqueue).not.toHaveBeenCalled();
  });

  it("still succeeds when the enqueue reports failure, leaving the version queued", async () => {
    const { service } = uploadService(
      async () => createdVersion,
      async () => false,
    );

    const result = await service.uploadDocument(upload);

    expect(result).toMatchObject({ currentVersion: 1, status: "queued" });
  });
});

type NextVersion = Awaited<ReturnType<DocumentRepository["createNextVersion"]>>;

const nextVersion: NonNullable<NextVersion> = {
  document: { id: "doc-1", type: "invoice", title: "Meridian invoice" },
  version: { id: "version-2", versionNo: 2, status: "queued" },
};

function versionService(
  createNextVersion: () => Promise<NextVersion>,
  enqueue: JobQueue["enqueue"] = vi.fn().mockResolvedValue(true),
) {
  const repository = { createNextVersion: vi.fn(createNextVersion) };
  const queue = { enqueue: vi.fn(enqueue) };
  const service = new DocumentService(repository as unknown as DocumentRepository, queue);
  return { service, queue };
}

describe("DocumentService.addVersion", () => {
  it("returns the document's summary at the new version", async () => {
    const { service } = versionService(async () => nextVersion);

    expect(await service.addVersion("doc-1", upload.pdf)).toStrictEqual({
      id: "doc-1",
      type: "invoice",
      title: "Meridian invoice",
      currentVersion: 2,
      status: "queued",
      progress: NO_PROGRESS,
    });
  });

  it("throws a 404 NOT_FOUND HttpError for an unknown document and enqueues nothing", async () => {
    const { service, queue } = versionService(async () => null);

    const error = await service.addVersion("doc-missing", upload.pdf).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(HttpError);
    expect(error).toMatchObject({ status: 404, code: "NOT_FOUND" });
    expect(queue.enqueue).not.toHaveBeenCalled();
  });

  it("enqueues the new version only after it has been stored", async () => {
    let commit!: (created: NextVersion) => void;
    const { service, queue } = versionService(
      () => new Promise<NextVersion>((resolve) => (commit = resolve)),
    );

    const pending = service.addVersion("doc-1", upload.pdf);
    await new Promise((resolve) => setImmediate(resolve));
    expect(queue.enqueue).not.toHaveBeenCalled();

    commit(nextVersion);
    await pending;
    expect(queue.enqueue).toHaveBeenCalledExactlyOnceWith("version-2");
  });

  it("does not enqueue anything when storing the version fails", async () => {
    const dbError = new Error("connection lost");
    const { service, queue } = versionService(async () => {
      throw dbError;
    });

    await expect(service.addVersion("doc-1", upload.pdf)).rejects.toBe(dbError);
    expect(queue.enqueue).not.toHaveBeenCalled();
  });

  it("still succeeds when the enqueue reports failure, leaving the version queued", async () => {
    const { service } = versionService(
      async () => nextVersion,
      async () => false,
    );

    expect(await service.addVersion("doc-1", upload.pdf)).toMatchObject({
      currentVersion: 2,
      status: "queued",
    });
  });
});

type RetryResult = Awaited<ReturnType<DocumentRepository["retryCurrentVersion"]>>;

const retried: RetryResult = {
  outcome: "retried",
  document: { id: "doc-1", type: "invoice", title: "Meridian invoice" },
  versionId: "version-3",
  versionNo: 3,
};

function retryService(
  retryCurrentVersion: () => Promise<RetryResult>,
  enqueue: JobQueue["enqueue"] = vi.fn().mockResolvedValue(true),
) {
  const repository = { retryCurrentVersion: vi.fn(retryCurrentVersion) };
  const queue = { enqueue: vi.fn(enqueue) };
  const service = new DocumentService(repository as unknown as DocumentRepository, queue);
  return { service, queue };
}

describe("DocumentService.retryExtraction", () => {
  it("returns the document's summary at the retried version, queued", async () => {
    const { service } = retryService(async () => retried);

    expect(await service.retryExtraction("doc-1")).toStrictEqual({
      id: "doc-1",
      type: "invoice",
      title: "Meridian invoice",
      currentVersion: 3,
      status: "queued",
      progress: NO_PROGRESS,
    });
  });

  it("enqueues the retried version only after it has been re-queued in the database", async () => {
    let commit!: (result: RetryResult) => void;
    const { service, queue } = retryService(
      () => new Promise<RetryResult>((resolve) => (commit = resolve)),
    );

    const pending = service.retryExtraction("doc-1");
    await new Promise((resolve) => setImmediate(resolve));
    expect(queue.enqueue).not.toHaveBeenCalled();

    commit(retried);
    await pending;
    expect(queue.enqueue).toHaveBeenCalledExactlyOnceWith("version-3");
  });

  it("throws a 404 NOT_FOUND HttpError for an unknown document and enqueues nothing", async () => {
    const { service, queue } = retryService(async () => ({ outcome: "not_found" }));

    const error = await service.retryExtraction("doc-missing").catch((e: unknown) => e);

    expect(error).toBeInstanceOf(HttpError);
    expect(error).toMatchObject({ status: 404, code: "NOT_FOUND" });
    expect(queue.enqueue).not.toHaveBeenCalled();
  });

  it.each(["queued", "extracting", "extracted", "superseded"] as const)(
    "throws a 409 NOT_RETRYABLE naming the current status (%s) and enqueues nothing",
    async (status) => {
      const { service, queue } = retryService(async () => ({ outcome: "not_retryable", status }));

      const error = await service.retryExtraction("doc-1").catch((e: unknown) => e);

      expect(error).toBeInstanceOf(HttpError);
      expect(error).toMatchObject({
        status: 409,
        code: "NOT_RETRYABLE",
        message: expect.stringContaining(status),
      });
      expect(queue.enqueue).not.toHaveBeenCalled();
    },
  );

  it("does not enqueue anything when re-queueing in the database fails", async () => {
    const dbError = new Error("connection lost");
    const { service, queue } = retryService(async () => {
      throw dbError;
    });

    await expect(service.retryExtraction("doc-1")).rejects.toBe(dbError);
    expect(queue.enqueue).not.toHaveBeenCalled();
  });

  it("still succeeds when the enqueue reports failure, leaving the version queued", async () => {
    const { service } = retryService(
      async () => retried,
      async () => false,
    );

    expect(await service.retryExtraction("doc-1")).toMatchObject({
      currentVersion: 3,
      status: "queued",
    });
  });
});
