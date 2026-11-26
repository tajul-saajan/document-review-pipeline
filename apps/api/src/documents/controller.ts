import { type Request, type Response, Router } from "express";
import type { DocumentService } from "./service.js";

export class DocumentController {
  constructor(private readonly documents: DocumentService) {}

  // Handlers are registered only here, each through an arrow, so a method can never be handed
  // to Express detached from `this`.
  routes(): Router {
    const router = Router();
    router.get("/", (req, res) => this.list(req, res));
    return router;
  }

  async list(_req: Request, res: Response): Promise<void> {
    res.json(await this.documents.listDocuments());
  }
}
