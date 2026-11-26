import { readFile } from "node:fs/promises";
import path from "node:path";
import { DocumentType } from "@lomi/core";
import { z } from "zod";
import { createPrismaClient } from "./index.js";

const manifestVersion = z.object({
  version: z.number().int().positive(),
  file: z.string(),
});

const manifestDocument = z.object({
  id: z.string().min(1),
  type: z.enum(Object.values(DocumentType)),
  title: z.string().min(1),
  versions: z.array(manifestVersion).min(1),
});

const fixturesDir =
  process.env.FIXTURES_DIR ?? path.resolve(import.meta.dirname, "../../../fixtures");

// Only version 1 is seeded (per the brief); later versions arrive through the upload API.
// Seeding writes Postgres only: the worker's reconciler enqueues anything left `queued`,
// so the seed never depends on Redis being up.
async function seed(): Promise<void> {
  const raw: unknown = JSON.parse(await readFile(path.join(fixturesDir, "documents.json"), "utf8"));
  const manifest = z.array(manifestDocument).parse(raw);
  const prisma = createPrismaClient();

  try {
    for (const { id, type, title, versions } of manifest) {
      const first = versions.find(({ version }) => version === 1);
      if (!first) throw new Error(`manifest entry ${id} has no version 1`);

      await prisma.document.upsert({
        where: { id },
        create: { id, type, title },
        update: {},
      });

      // Empty update: re-runs (every `docker compose up`) must not reset a version
      // that has already been extracted or reviewed.
      await prisma.documentVersion.upsert({
        where: { documentId_versionNo: { documentId: id, versionNo: 1 } },
        create: {
          documentId: id,
          versionNo: 1,
          pdf: await readFile(path.join(fixturesDir, first.file)),
        },
        update: {},
      });
    }
    console.log(`seeded ${manifest.length} documents (version 1)`);
  } finally {
    await prisma.$disconnect();
  }
}

await seed();
