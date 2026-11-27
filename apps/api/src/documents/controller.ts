import { DocumentType } from "@lomi/core";
import { type Request, type Response, Router } from "express";
import multer from "multer";
import { z } from "zod";
import { HttpError } from "../errors.js";
import type { DocumentService } from "./service.js";

export interface DocumentControllerOptions {
  maxUploadBytes: number;
}

const uploadRequest = z.object({
  type: z.enum(Object.values(DocumentType)),
  title: z.string().trim().min(1).max(200).optional(),
  file: z.custom<Express.Multer.File>((file) => file !== undefined, "A PDF file is required"),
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
    router.post("/", this.upload.single("file"), (req, res) => this.create(req, res));
    return router;
  }

  async list(_req: Request, res: Response): Promise<void> {
    res.json(await this.documents.listDocuments());
  }

  async create(req: Request, res: Response): Promise<void> {
    const { type, title, file } = uploadRequest.parse({ ...req.body, file: req.file });
    // The client-supplied MIME type is just a claim; the file's own header is the evidence.
    if (!isPdf(file.buffer)) {
      throw new HttpError(415, "UNSUPPORTED_MEDIA_TYPE", "The uploaded file is not a PDF.");
    }
    const document = await this.documents.uploadDocument({
      type,
      title: title ?? titleFromFileName(file.originalname),
      // Copied into a plain ArrayBuffer-backed array, the type Prisma's Bytes column accepts.
      pdf: new Uint8Array(file.buffer),
    });
    res.status(201).location(`/documents/${document.id}`).json(document);
  }
}

function isPdf(bytes: Buffer): boolean {
  return bytes.subarray(0, 5).toString("latin1") === "%PDF-";
}

function titleFromFileName(name: string): string {
  return name.replace(/\.pdf$/i, "").trim() || "Untitled document";
}
