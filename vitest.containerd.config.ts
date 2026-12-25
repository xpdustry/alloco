import { defineConfig } from "vitest/config";

export default defineConfig({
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
