import { createPrismaClient } from "@lomi/db";
import { Redis } from "ioredis";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { DocumentController } from "./documents/controller.js";
import { DocumentRepository } from "./documents/repository.js";
import { DocumentService } from "./documents/service.js";
import { ExtractionQueue } from "./queue.js";
import { ValueController } from "./values/controller.js";
import { ValueRepository } from "./values/repository.js";
import { ValueService } from "./values/service.js";

// Crash rather than limp on: after an uncaught error the process state is unknown, and
// all durable state is in Postgres, so a restart (compose `restart: unless-stopped`) is safe.
// Express 5 already routes async handler rejections to the error middleware; these catch
// everything outside a request.
process.on("uncaughtException", (err) => {
  console.error("uncaught exception", err);
  process.exit(1);
});
process.on("unhandledRejection", (reason) => {
  console.error("unhandled rejection", reason);
  process.exit(1);
});

const { PORT, DATABASE_URL, REDIS_URL, MAX_UPLOAD_BYTES } = loadConfig();
const prisma = createPrismaClient(DATABASE_URL);
// Offline queue off: while Redis is down, enqueue fails at once instead of buffering, so the
// upload request returns immediately and the worker's reconciler takes over.
const redis = new Redis(REDIS_URL, { enableOfflineQueue: false, maxRetriesPerRequest: 1 });
redis.on("error", (err) => console.error("redis error", err.message));
const queue = new ExtractionQueue(redis);

const documents = new DocumentController(
  new DocumentService(new DocumentRepository(prisma), queue),
  { maxUploadBytes: MAX_UPLOAD_BYTES },
);
const values = new ValueController(new ValueService(new ValueRepository(prisma)));

const server = createApp({ documents, values }).listen(PORT, () => {
  console.log(`api listening on :${PORT}`);
});

// Compose sends SIGTERM on stop/restart; draining first lets in-flight requests finish.
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => {
    server.close(() => {
      void Promise.allSettled([queue.close()])
        .then(() => Promise.allSettled([redis.quit(), prisma.$disconnect()]))
        .finally(() => process.exit(0));
    });
  });
}
