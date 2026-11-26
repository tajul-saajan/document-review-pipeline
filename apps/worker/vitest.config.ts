import { defineConfig } from "vitest/config";

// Both projects run under the package's `test` script (`vitest run`). Integration tests share
// one Postgres and one Redis started in globalSetup, so their files run one at a time
// (Vitest only honours fileParallelism at the root, not per project).
export default defineConfig({
  test: {
    fileParallelism: false,
    projects: [
      {
        test: {
          name: "unit",
          include: ["test/unit/**/*.test.ts"],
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
