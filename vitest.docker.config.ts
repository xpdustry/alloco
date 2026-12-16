import { defineConfig } from "vitest/config";

// Real-Docker labs (`pnpm test:docker`; pass `--host` on a root VM with Docker 29).
// Env overrides live in `app/docker-labs/Lab.ts`; none is required.
export default defineConfig({
  test: {
    name: "docker",
    include: ["packages/server/src/**/*.docker.test.ts"],
    globalSetup: ["packages/server/src/app/docker-labs/CheckoutImages.ts"],
    // What tests mint IDs with, as in vitest.config.ts.
    setupFiles: ["packages/contract/src/TestIdsSetup.ts"],
    // Default serial on a single engine; DindPlan enables --fileParallelism only for SHARED files.
    fileParallelism: false,
    testTimeout: 300_000,
    hookTimeout: 300_000,
  },
});
