import { createPrismaClient } from "@lomi/db";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { DocumentController } from "./documents/controller.js";
import { DocumentRepository } from "./documents/repository.js";
import { DocumentService } from "./documents/service.js";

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

const { PORT, DATABASE_URL } = loadConfig();
const prisma = createPrismaClient(DATABASE_URL);

const documents = new DocumentController(new DocumentService(new DocumentRepository(prisma)));

const server = createApp({ documents }).listen(PORT, () => {
  console.log(`api listening on :${PORT}`);
});

// Compose sends SIGTERM on stop/restart; draining first lets in-flight requests finish.
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => {
    server.close(() => {
      void prisma.$disconnect().finally(() => process.exit(0));
    });
  });
}
