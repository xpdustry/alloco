import { defineConfig, devices } from "@playwright/test";

import { nodeOf, WORKERS } from "./e2e/nodes.ts";

/** Only what the fake node does slowly so the panel shows it: long enough for a flow to see. */
const SLOW = "2 seconds";

export default defineConfig({
  testDir: "e2e",
  workers: WORKERS,
  fullyParallel: true,
  forbidOnly: process.env["CI"] !== undefined,
  reporter: process.env["CI"] === undefined ? "list" : [["list"], ["github"]],
  use: {
    trace: "retain-on-failure",
  },
  projects: [
    {
      name: "desktop",
      use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } },
    },
    // Flows whose screens change with the width; the rest are the same requests on a phone.
    { name: "phone", use: { ...devices["Pixel 7"] }, grep: /@mobile/u },
  ],
  // The built panel served by the node over fakes (`pnpm serve:fake`), on loopback only. Started
  // one after another: the first builds the panel the others serve.
  webServer: Array.from({ length: WORKERS }, (_, index) => ({
    command:
      index === 0
        ? "pnpm build && exec node ../server/src/app/ServeFake.ts"
        : "exec node ../server/src/app/ServeFake.ts",
    url: `${nodeOf(index).url}/v1/healthz`,
    timeout: 180_000,
    reuseExistingServer: false,
    gracefulShutdown: { signal: "SIGTERM", timeout: 5_000 },
    env: { ALLOCO_PORT: String(nodeOf(index).port), ALLOCO_FAKE_SLOW: SLOW },
  })),
});
