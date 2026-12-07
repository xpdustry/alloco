import { defineConfig } from "vitest/config";

// The shipped recipes against their real upstreams: `pnpm test:canary`, as `pnpm test:docker`
// runs (root, Docker 29, a throwaway VM or `pnpm test:integration --canary`). Weekly in CI, never
// on a PR: a PaperMC or GitHub outage fails it, not the labs.
export default defineConfig({
  test: {
    name: "canary",
    include: ["packages/server/src/**/*.canary.test.ts"],
    globalSetup: ["packages/server/src/app/docker-labs/CheckoutImages.ts"],
    fileParallelism: false,
    testTimeout: 600_000,
    hookTimeout: 600_000,
  },
});
