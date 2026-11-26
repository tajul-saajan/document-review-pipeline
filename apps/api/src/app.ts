import express, { type Express } from "express";
import type { DocumentController } from "./documents/controller.js";
import { handleError, notFound } from "./errors.js";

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

  app.use(notFound);
  app.use(handleError);

  return app;
}
