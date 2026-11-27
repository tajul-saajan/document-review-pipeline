import { randomUUID } from "node:crypto";
import type { DocumentSummaryDto } from "@lomi/contracts";
import { type DocumentType, isDocumentType } from "@lomi/core";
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
}
