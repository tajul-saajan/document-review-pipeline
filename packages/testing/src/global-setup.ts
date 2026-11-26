import { execFileSync } from "node:child_process";
import path from "node:path";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { RedisContainer } from "@testcontainers/redis";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  export interface ProvidedContext {
    databaseUrl: string;
    redisUrl?: string;
  }
}

const dbPackageDir = path.resolve(import.meta.dirname, "../../db");

export interface InfraOptions {
  redis?: boolean;
}

// Same images as docker-compose.yml, started once per run. The real migrations are applied,
// so the tests exercise the schema that ships.
export function createGlobalSetup({ redis = false }: InfraOptions = {}) {
  return async function setup(project: TestProject) {
    const [postgres, redisContainer] = await Promise.all([
      new PostgreSqlContainer("postgres:16-alpine").start(),
      redis ? new RedisContainer("redis:7-alpine").start() : undefined,
    ]);

    const databaseUrl = postgres.getConnectionUri();
    execFileSync("pnpm", ["exec", "prisma", "migrate", "deploy"], {
      cwd: dbPackageDir,
      env: { ...process.env, DATABASE_URL: databaseUrl },
      stdio: "pipe",
    });

    project.provide("databaseUrl", databaseUrl);
    if (redisContainer) project.provide("redisUrl", redisContainer.getConnectionUrl());

    return async () => {
      await Promise.all([postgres.stop(), redisContainer?.stop()]);
    };
  };
}
