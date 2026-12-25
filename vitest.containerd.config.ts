import { defineConfig } from "vitest/config";

import { shellText } from "./scripts/VitestShell.ts";

export default defineConfig({
  plugins: [shellText],
  test: {
    name: "containerd",
    include: ["packages/labs/src/containerd/*.containerd.test.ts"],
    globalSetup: ["packages/labs/src/containerd/CheckoutImages.ts"],
    setupFiles: ["packages/contract/src/TestIdsSetup.ts"],
    fileParallelism: false,
    testTimeout: 300_000,
    hookTimeout: 300_000,
  },
});
