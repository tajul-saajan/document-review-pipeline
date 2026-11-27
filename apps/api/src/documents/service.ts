import { randomUUID } from "node:crypto";
import type { DocumentDetailDto, DocumentSummaryDto, ProgressDto } from "@lomi/contracts";
import {
  countProgress,
  type DocumentType,
  FIELDS,
  isDocumentType,
  type ProgressCounts,
  type ReviewState,
  reviewState,
  VersionStatus,
} from "@lomi/core";
import { HttpError } from "../errors.js";
import type { JobQueue } from "../queue.js";
import { toPreviousDto, toValueDto } from "./mappers.js";
import type { DocumentRepository } from "./repository.js";

export interface UploadInput {
  type: DocumentType;
  title: string;
  pdf: Uint8Array<ArrayBuffer>;
}

export class DocumentService {
  constructor(
    private readonly documents: DocumentRepository,
    private readonly queue: JobQueue,
  ) {}

  async listDocuments(): Promise<DocumentSummaryDto[]> {
    const documents = await this.documents.findAllWithLatestVersion();
    const currentIds = documents.flatMap(({ versions: [latest] }) => (latest ? [latest.id] : []));
    const progress = await this.progressFor(currentIds);

    return documents.flatMap(({ id, type, title, versions: [latest] }) => {
      // Every write path validates the type and creates version 1 with the document, so a
      // miss here is corrupt data; skipping it keeps one bad row from breaking the whole list,
      // and the warning keeps the skip from being silent.
      if (!latest || !isDocumentType(type)) {
        console.warn(`skipping document ${id}: ${latest ? `unknown type ${type}` : "no versions"}`);
        return [];
      }
      return [
        {
          id,
          type,
          title,
          currentVersion: latest.versionNo,
          status: latest.status,
          progress: progress.get(latest.id) ?? countProgress([]),
        },
      ];
    });
  }

  // Progress of the current version only: earlier versions are history, not open work.
  async getProgress(documentId: string): Promise<ProgressDto> {
    const document = await this.documents.findWithVersions(documentId);
    if (!document) throw new HttpError(404, "NOT_FOUND", "Document not found.");
    const current = document.versions.at(-1);
    if (!current) throw new Error(`document ${document.id} has no versions`);

    const progress = await this.progressFor([current.id]);
    return {
      versionNo: current.versionNo,
      status: current.status,
      ...(progress.get(current.id) ?? countProgress([])),
    };
  }

  // Counting goes through core's reviewState/countProgress, the same rule the detail page uses
  // per value, so the numbers can't disagree with what a reviewer sees.
  private async progressFor(versionIds: string[]): Promise<Map<string, ProgressCounts>> {
    const rows = await this.documents.findLatestReviews(versionIds);
    const states = new Map<string, ReviewState[]>();
    for (const { versionId, action, carriedFromReviewId } of rows) {
      const state = reviewState(action ? { action, carriedFromReviewId } : null);
      states.set(versionId, [...(states.get(versionId) ?? []), state]);
    }
    return new Map(versionIds.map((id) => [id, countProgress(states.get(id) ?? [])]));
  }

  // Shows the current version unless another is requested, so earlier versions and their
  // reviews stay viewable. Each value is paired with the same field from the latest earlier
  // *extracted* version (superseded and failed ones have nothing to compare against).
  async getDocument(documentId: string, versionNo?: number): Promise<DocumentDetailDto> {
    const document = await this.documents.findWithVersions(documentId);
    if (!document) throw new HttpError(404, "NOT_FOUND", "Document not found.");
    const { id, type, title, versions } = document;
    if (!isDocumentType(type)) throw new Error(`document ${id} has unknown type ${type}`);

    const current = versions.at(-1);
    if (!current) throw new Error(`document ${id} has no versions`);
    const shown =
      versionNo === undefined ? current : versions.find((v) => v.versionNo === versionNo);
    if (!shown) throw new HttpError(404, "VERSION_NOT_FOUND", "Version not found.");

    const previous = versions
      .filter((v) => v.versionNo < shown.versionNo && v.status === VersionStatus.Extracted)
      .at(-1);

    const [rows, previousRows, text] = await Promise.all([
      this.documents.findValuesWithLatestReview(shown.id),
      previous ? this.documents.findValuesWithLatestReview(previous.id) : Promise.resolve([]),
      this.documents.findParsedText(shown.id),
    ]);

    // Field order follows the document type's definition, not insertion or alphabetical order.
    const order = FIELDS[type].map(({ field }) => field);
    rows.sort((a, b) => order.indexOf(a.field) - order.indexOf(b.field));

    return {
      id,
      type,
      title,
      currentVersion: current.versionNo,
      version: {
        versionNo: shown.versionNo,
        status: shown.status,
        lastError: shown.lastError,
        createdAt: shown.createdAt.toISOString(),
        text,
      },
      versions: versions.map(({ versionNo, status, createdAt }) => ({
        versionNo,
        status,
        createdAt: createdAt.toISOString(),
      })),
      values: rows.map((row) =>
        toValueDto(
          row,
          previous
            ? toPreviousDto(
                previous.versionNo,
                previousRows.find((p) => p.field === row.field),
              )
            : null,
        ),
      ),
    };
  }

  // Postgres first, queue second: once the version row is committed the upload has succeeded,
  // whatever happens to the enqueue (see JobQueue). Never waits for extraction.
  async uploadDocument({ type, title, pdf }: UploadInput): Promise<DocumentSummaryDto> {
    const id = `doc-${randomUUID()}`;
    const version = await this.documents.createWithFirstVersion({ id, type, title, pdf });
    await this.queue.enqueue(version.id);
    return {
      id,
      type,
      title,
      currentVersion: version.versionNo,
      status: version.status,
      progress: countProgress([]),
    };
  }

  // Only the current version, and only when it failed: an older failed version has been replaced,
  // and re-extracting an extracted one would create a second set of values.
  async retryExtraction(documentId: string): Promise<DocumentSummaryDto> {
    const result = await this.documents.retryCurrentVersion(documentId);
    if (result.outcome === "not_found") {
      throw new HttpError(404, "NOT_FOUND", "Document not found.");
    }
    if (result.outcome === "not_retryable") {
      throw new HttpError(
        409,
        "NOT_RETRYABLE",
        `Only a failed version can be retried; the current version is ${result.status}.`,
      );
    }

    const { document, versionId, versionNo } = result;
    if (!isDocumentType(document.type)) {
      throw new Error(`document ${document.id} has unknown type ${document.type}`);
    }
    await this.queue.enqueue(versionId);
    return {
      id: document.id,
      type: document.type,
      title: document.title,
      currentVersion: versionNo,
      status: VersionStatus.Queued,
      // A failed version has no values, so there is nothing to count yet.
      progress: countProgress([]),
    };
  }

  // Always accepted: a newer document replaces any version still in progress (supersede), so
  // nobody reviews an outdated version. Same Postgres-first, queue-second rule as upload.
  async addVersion(documentId: string, pdf: Uint8Array<ArrayBuffer>): Promise<DocumentSummaryDto> {
    const created = await this.documents.createNextVersion(documentId, pdf);
    if (!created) throw new HttpError(404, "NOT_FOUND", "Document not found.");

    const { document, version } = created;
    if (!isDocumentType(document.type)) {
      throw new Error(`document ${document.id} has unknown type ${document.type}`);
    }
    await this.queue.enqueue(version.id);
    return {
      id: document.id,
      type: document.type,
      title: document.title,
      currentVersion: version.versionNo,
      status: version.status,
      // The new version has just been queued, so none of its values exist yet.
      progress: countProgress([]),
    };
  }
}
