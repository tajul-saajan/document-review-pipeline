import { Router } from "express";
import type { DocumentService } from "./service.js";

export function documentController(documents: DocumentService): Router {
  const router = Router();

  router.get("/", async (_req, res) => {
    res.json(await documents.listDocuments());
  });

  return router;
}
