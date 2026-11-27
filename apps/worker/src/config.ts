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
  // Optional so the stack starts without a key; extractions then fail visibly and stay
  // retryable instead of the worker refusing to boot. Compose passes "" when unset.
  ANTHROPIC_API_KEY: z
    .string()
    .optional()
    .transform((key) => key || undefined),
  LLM_MODEL: z.string().min(1).default("claude-opus-5-5"),
  LLM_EFFORT: z.enum(["low", "medium", "high", "xhigh", "max"]).default("medium"),
  LLM_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
  // Server-side refusal fallback (beta). On by default; "off" if the key's platform rejects it.
  LLM_FALLBACKS: z.enum(["default", "off"]).default("default"),
});

export type Config = z.infer<typeof envSchema>;

// Parsed once at startup so a misconfigured container fails immediately.
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return envSchema.parse(env);
}
