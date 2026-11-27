import { randomUUID } from "node:crypto";
import type { DocumentSummaryDto } from "@lomi/contracts";
import { type DocumentType, isDocumentType } from "@lomi/core";
import { HttpError } from "../errors.js";
import type { JobQueue } from "../queue.js";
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

    return documents.flatMap(({ id, type, title, versions: [latest] }) => {
      // Every write path validates the type and creates version 1 with the document, so a
      // miss here is corrupt data; skipping it keeps one bad row from breaking the whole list,
      // and the warning keeps the skip from being silent.
      if (!latest || !isDocumentType(type)) {
        console.warn(`skipping document ${id}: ${latest ? `unknown type ${type}` : "no versions"}`);
        return [];
      }
      return [{ id, type, title, currentVersion: latest.versionNo, status: latest.status }];
    });
  }

  // Postgres first, queue second: once the version row is committed the upload has succeeded,
  // whatever happens to the enqueue (see JobQueue). Never waits for extraction.
  async uploadDocument({ type, title, pdf }: UploadInput): Promise<DocumentSummaryDto> {
    const id = `doc-${randomUUID()}`;
    const version = await this.documents.createWithFirstVersion({ id, type, title, pdf });
    await this.queue.enqueue(version.id);
    return { id, type, title, currentVersion: version.versionNo, status: version.status };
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
    };
  }
}
