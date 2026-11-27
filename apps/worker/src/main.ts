import Anthropic from "@anthropic-ai/sdk";
import { EXTRACTION_QUEUE, type ExtractionJob } from "@lomi/contracts";
import { createPrismaClient } from "@lomi/db";
import { Queue, Worker } from "bullmq";
import { Redis } from "ioredis";
import { loadConfig } from "./config.js";
import { ClaudeExtractor, type Extractor, MissingKeyExtractor } from "./extraction/llm.js";
import { parsePdf } from "./extraction/pdf.js";
import { Reconciler } from "./extraction/reconciler.js";
import { ExtractionRepository } from "./extraction/repository.js";
import { ExtractionService } from "./extraction/service.js";

// Crash rather than limp on: all durable state is in Postgres and any claimed version is
// recovered by the reconciler once its lease expires, so a restart is always safe.
process.on("uncaughtException", (err) => {
  console.error("uncaught exception", err);
  process.exit(1);
});
process.on("unhandledRejection", (reason) => {
  console.error("unhandled rejection", reason);
  process.exit(1);
});

const config = loadConfig();
// BullMQ requires maxRetriesPerRequest: null for connections a Worker blocks on.
const connection = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null });
const prisma = createPrismaClient(config.DATABASE_URL);

let extractor: Extractor;
if (config.ANTHROPIC_API_KEY) {
  const client = new Anthropic({
    apiKey: config.ANTHROPIC_API_KEY,
    timeout: config.LLM_TIMEOUT_MS,
  });
  extractor = new ClaudeExtractor(client.beta.messages, {
    model: config.LLM_MODEL,
    effort: config.LLM_EFFORT,
    fallbacks: config.LLM_FALLBACKS,
  });
} else {
  console.warn("ANTHROPIC_API_KEY is not set: extractions will fail until it is configured");
  extractor = new MissingKeyExtractor();
}

const versions = new ExtractionRepository(prisma);
const extraction = new ExtractionService(prisma, versions, parsePdf, extractor, {
  leaseMs: config.LEASE_MS,
  maxAttempts: config.MAX_ATTEMPTS,
});
const queue = new Queue<ExtractionJob>(EXTRACTION_QUEUE, { connection });
const reconciler = new Reconciler(versions, queue, config.MAX_ATTEMPTS);

const worker = new Worker<ExtractionJob>(
  EXTRACTION_QUEUE,
  async ({ data: { versionId } }) => {
    const result = await extraction.process(versionId);
    console.log(`version ${versionId}: ${result}`);
  },
  { connection, concurrency: config.CONCURRENCY },
);
worker.on("failed", (job, err) => console.error(`job ${job?.id} errored`, err));
// Without listeners, ioredis connection errors surface as unhandled `error` events and crash
// the process, killing in-flight extractions; ioredis reconnects on its own.
worker.on("error", (err) => console.error("worker redis error", err));
queue.on("error", (err) => console.error("queue redis error", err));

reconciler.start(config.RECONCILE_INTERVAL_MS);
console.log("worker started");

// Lets an in-flight extraction finish on stop/restart; anything cut off is recovered
// through its lease.
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => {
    reconciler.stop();
    void Promise.allSettled([worker.close(), queue.close()])
      .then(() => Promise.allSettled([connection.quit(), prisma.$disconnect()]))
      .finally(() => process.exit(0));
  });
}
