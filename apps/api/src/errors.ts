import { Prisma } from "@lomi/db";
import type { ErrorRequestHandler, RequestHandler } from "express";
import multer from "multer";
import { ZodError } from "zod";

// Services throw this for outcomes the client caused (unknown id, conflicting state); anything
// else reaching the error handler is our fault and becomes a 500.
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

interface ErrorBody {
  error: { code: string; message: string; details?: { field: string; message: string }[] };
}

export const notFound: RequestHandler = (_req, res) => {
  res.status(404).json(body("NOT_FOUND", "Not found"));
};

export const handleError: ErrorRequestHandler = (err: unknown, _req, res, next) => {
  if (res.headersSent) return next(err);
  const [status, payload] = toResponse(err);
  if (status >= 500) console.error(err);
  res.status(status).json(payload);
};

function toResponse(err: unknown): [number, ErrorBody] {
  if (err instanceof HttpError) return [err.status, body(err.code, err.message)];

  if (err instanceof ZodError) {
    const details = err.issues.map(({ path, message }) => ({ field: path.join("."), message }));
    return [422, { error: { code: "VALIDATION_FAILED", message: "Invalid request", details } }];
  }

  // A unique-constraint race the per-document lock should already prevent; if it happens anyway,
  // it's a conflict the client can retry, not a server fault.
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
    return [409, body("CONFLICT", "The request conflicts with a concurrent change. Retry.")];
  }

  // Multer's errors carry no HTTP status; they are all problems with the uploaded request.
  if (err instanceof multer.MulterError) {
    return err.code === "LIMIT_FILE_SIZE"
      ? [413, body("FILE_TOO_LARGE", "The uploaded file is too large.")]
      : [400, body("BAD_REQUEST", err.message)];
  }

  // Express's own middleware (e.g. the JSON body parser) marks client errors with a 4xx
  // status; `expose` says whether its message is safe to return.
  if (isClientError(err)) {
    return [err.status, body("BAD_REQUEST", err.expose ? err.message : "Bad request")];
  }

  return [500, body("INTERNAL_ERROR", "Internal server error")];
}

function isClientError(err: unknown): err is { status: number; expose?: boolean; message: string } {
  if (typeof err !== "object" || err === null || !("status" in err)) return false;
  const { status } = err as { status: unknown };
  return typeof status === "number" && status >= 400 && status < 500;
}

function body(code: string, message: string): ErrorBody {
  return { error: { code, message } };
}
