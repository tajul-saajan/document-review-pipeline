import { configDefaults, defineConfig } from "vitest/config";

// Same split as apps/worker. Integration tests share one Postgres started in globalSetup, so
// their files run one at a time (Vitest only honours fileParallelism at the root, not per project).
// Infra and shared helpers come from @lomi/testing.
export default defineConfig({
  test: {
    fileParallelism: false,
    projects: [
      {
        test: {
          name: "unit",
          include: ["test/**/*.test.ts"],
          exclude: [...configDefaults.exclude, "test/integration/**"],
        },
      },
      {
        test: {
          name: "integration",
          include: ["test/integration/**/*.test.ts"],
          globalSetup: ["test/integration/global-setup.ts"],
          testTimeout: 30_000,
          hookTimeout: 30_000,
        },
      },
    ],
  },
});
