import express, { type ErrorRequestHandler, type Express } from "express";
import type { DocumentController } from "./documents/controller.js";

export interface AppControllers {
  documents: DocumentController;
}

export function createApp({ documents }: AppControllers): Express {
  const app = express();
  app.use(express.json());

  app.get("/health", (_req, res) => {
    res.json({ status: "UP" });
  });

  app.use("/documents", documents.routes());

  const handleError: ErrorRequestHandler = (err, _req, res, _next) => {
    console.error(err);
    res.status(500).json({ error: { code: "INTERNAL_ERROR", message: "Internal server error" } });
  };
  app.use(handleError);

  return app;
}
