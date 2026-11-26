import { z } from "zod";

const envSchema = z.object({
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  // Worst-case recovery after a crash is LEASE_MS + RECONCILE_INTERVAL_MS. The lease is
  // renewed while a run is alive, so it doesn't need to cover the slowest LLM call.
  LEASE_MS: z.coerce.number().int().positive().default(30_000),
  MAX_ATTEMPTS: z.coerce.number().int().positive().default(3),
  RECONCILE_INTERVAL_MS: z.coerce.number().int().positive().default(10_000),
  CONCURRENCY: z.coerce.number().int().positive().default(2),
});

export type Config = z.infer<typeof envSchema>;

// Parsed once at startup so a misconfigured container fails immediately.
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return envSchema.parse(env);
}
