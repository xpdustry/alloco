import { defineConfig } from "vitest/config";

// The real-Docker labs: `pnpm test:docker`, as root with Docker 29 (they start containers, bind
// 80/443 and chown volumes), on a throwaway VM or inside `pnpm test:integration`'s own engine.
// `app/docker-labs/Lab.ts` lists the variables; none is required.
export default defineConfig({
  test: {
    name: "docker",
    include: ["packages/server/src/**/*.docker.test.ts"],
    // Builds alloco's image from this checkout once, unless `ALLOCO_LAB_WORKER_IMAGE` names one.
    globalSetup: ["packages/server/src/app/docker-labs/CheckoutImages.ts"],
    // One engine and one host network, shared: labs in parallel would only race each other.
    fileParallelism: false,
    testTimeout: 300_000,
    hookTimeout: 300_000,
  },
});
