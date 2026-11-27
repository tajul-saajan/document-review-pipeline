import { DocumentType } from "@lomi/core";
import { type Request, type Response, Router } from "express";
import multer from "multer";
import { z } from "zod";
import { HttpError } from "../errors.js";
import type { DocumentService } from "./service.js";

export interface DocumentControllerOptions {
  maxUploadBytes: number;
}

const pdfFile = z.custom<Express.Multer.File>(
  (file) => file !== undefined,
  "A PDF file is required",
);

const uploadRequest = z.object({
  type: z.enum(Object.values(DocumentType)),
  title: z.string().trim().min(1).max(200).optional(),
  file: pdfFile,
});

const versionRequest = z.object({ id: z.string().min(1), file: pdfFile });

const documentIdParam = z.object({ id: z.string().min(1) });

const detailRequest = z.object({
  id: z.string().min(1),
  version: z.coerce.number().int().positive().optional(),
});

export class DocumentController {
  private readonly upload: multer.Multer;

  constructor(
    private readonly documents: DocumentService,
    { maxUploadBytes }: DocumentControllerOptions,
  ) {
    this.upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: maxUploadBytes } });
  }

  // Handlers are registered only here, each through an arrow, so a method can never be handed
  // to Express detached from `this`.
  routes(): Router {
    const router = Router();
    router.get("/", (req, res) => this.list(req, res));
    router.get("/:id", (req, res) => this.detail(req, res));
    router.get("/:id/progress", (req, res) => this.progress(req, res));
    router.post("/", this.upload.single("file"), (req, res) => this.create(req, res));
    router.post("/:id/versions", this.upload.single("file"), (req, res) =>
      this.addVersion(req, res),
    );
    router.post("/:id/retry", (req, res) => this.retry(req, res));
    return router;
  }

  async list(_req: Request, res: Response): Promise<void> {
    res.json(await this.documents.listDocuments());
  }

  async detail(req: Request, res: Response): Promise<void> {
    const { id, version } = detailRequest.parse({ id: req.params.id, version: req.query.version });
    res.json(await this.documents.getDocument(id, version));
  }

  async progress(req: Request, res: Response): Promise<void> {
    const { id } = documentIdParam.parse({ id: req.params.id });
    res.json(await this.documents.getProgress(id));
  }

  // 202: the request only re-queues the work; extraction happens asynchronously.
  async retry(req: Request, res: Response): Promise<void> {
    const { id } = documentIdParam.parse({ id: req.params.id });
    res.status(202).json(await this.documents.retryExtraction(id));
  }

  async create(req: Request, res: Response): Promise<void> {
    const { type, title, file } = uploadRequest.parse({ ...req.body, file: req.file });
    const document = await this.documents.uploadDocument({
      type,
      title: title ?? titleFromFileName(file.originalname),
      pdf: pdfBytes(file),
    });
    res.status(201).location(`/documents/${document.id}`).json(document);
  }

  async addVersion(req: Request, res: Response): Promise<void> {
    const { id, file } = versionRequest.parse({ id: req.params.id, file: req.file });
    const document = await this.documents.addVersion(id, pdfBytes(file));
    res.status(201).location(`/documents/${document.id}`).json(document);
  }
}

// The client-supplied MIME type is just a claim; the file's own header is the evidence.
function pdfBytes(file: Express.Multer.File): Uint8Array<ArrayBuffer> {
  if (file.buffer.subarray(0, 5).toString("latin1") !== "%PDF-") {
    throw new HttpError(415, "UNSUPPORTED_MEDIA_TYPE", "The uploaded file is not a PDF.");
  }
  // Copied into a plain ArrayBuffer-backed array, the type Prisma's Bytes column accepts.
  return new Uint8Array(file.buffer);
}

function titleFromFileName(name: string): string {
  return name.replace(/\.pdf$/i, "").trim() || "Untitled document";
}
