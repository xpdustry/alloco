import { defineConfig } from "vitest/config";

// Shipped recipes against live upstreams (`pnpm test:recipes`; weekly in CI, never on PRs).
export default defineConfig({
  test: {
    name: "recipes",
    include: ["packages/server/src/**/*.recipes.test.ts"],
    globalSetup: ["packages/server/src/app/docker-labs/CheckoutImages.ts"],
    // What tests mint IDs with, as in vitest.config.ts.
    setupFiles: ["packages/contract/src/TestIdsSetup.ts"],
    fileParallelism: false,
    maxConcurrency: 4,
    testTimeout: 600_000,
    hookTimeout: 600_000,
  },
});
