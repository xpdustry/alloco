import { defineConfig } from "vitest/config";

import { shellText } from "./scripts/VitestShell.ts";

export default defineConfig({
  plugins: [shellText],
  test: {
    name: "recipes",
    include: ["packages/labs/src/containerd/*.recipes.test.ts"],
    globalSetup: ["packages/labs/src/containerd/CheckoutImages.ts"],
    setupFiles: ["packages/contract/src/TestIdsSetup.ts"],
    fileParallelism: false,
    maxConcurrency: 4,
    testTimeout: 600_000,
    hookTimeout: 600_000,
  },
});
