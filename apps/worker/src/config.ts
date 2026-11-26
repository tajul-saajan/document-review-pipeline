import { z } from "zod";

const envSchema = z.object({
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  // Must exceed the slowest expected LLM call, or a healthy run gets reclaimed mid-flight.
  LEASE_MS: z.coerce.number().int().positive().default(120_000),
  MAX_ATTEMPTS: z.coerce.number().int().positive().default(3),
  RECONCILE_INTERVAL_MS: z.coerce.number().int().positive().default(30_000),
  CONCURRENCY: z.coerce.number().int().positive().default(2),
});

export type Config = z.infer<typeof envSchema>;

// Parsed once at startup so a misconfigured container fails immediately.
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return envSchema.parse(env);
}
