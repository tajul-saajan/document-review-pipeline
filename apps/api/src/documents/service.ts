import type { DocumentSummaryDto } from "@lomi/contracts";
import { isDocumentType } from "@lomi/core";
import type { DocumentRepository } from "./repository.js";

export class DocumentService {
  constructor(private readonly documents: DocumentRepository) {}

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
}
