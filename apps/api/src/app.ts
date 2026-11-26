import express, { type ErrorRequestHandler, type Express } from "express";
import { documentController } from "./documents/controller.js";
import type { DocumentService } from "./documents/service.js";

export interface AppServices {
  documents: DocumentService;
}

export function createApp({ documents }: AppServices): Express {
  const app = express();
  app.use(express.json());

  app.get("/health", (_req, res) => {
    res.json({ status: "UP" });
  });

  app.use("/documents", documentController(documents));

  const handleError: ErrorRequestHandler = (err, _req, res, _next) => {
    console.error(err);
    res.status(500).json({ error: { code: "INTERNAL_ERROR", message: "Internal server error" } });
  };
  app.use(handleError);

  return app;
}
