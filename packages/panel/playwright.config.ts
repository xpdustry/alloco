import { defineConfig, devices } from "@playwright/test";

import { nodeOf, WORKERS } from "./e2e/nodes.ts";

/**
 * WebKit needs system libraries some hosts lack. Point this at a Playwright server that has them,
 * such as `playwright run-server` in the matching mcr.microsoft.com/playwright image.
 */
const WEBKIT_SERVER = process.env["ALLOCO_E2E_WEBKIT_SERVER"];
const webkit = WEBKIT_SERVER === undefined ? {} : { connectOptions: { wsEndpoint: WEBKIT_SERVER } };

export default defineConfig({
  testDir: "e2e",
  workers: WORKERS,
  fullyParallel: true,
  forbidOnly: process.env["CI"] !== undefined,
  reporter: process.env["CI"] === undefined ? "list" : [["list"], ["github"]],
  use: {
    trace: process.env["CI"] ? "retain-on-failure" : "off",
  },
  projects: [
    {
      name: "desktop",
      grepInvert: /@(?:phone|touch)/u,
      use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } },
    },
    // Untagged tests run on desktop, @phone on a phone, @mobile on both. @touch runs on every
    // touchscreen below: the pointer, not the width, decides how large a target is.
    { name: "phone", use: { ...devices["Pixel 7"] }, grep: /@(?:mobile|phone|touch)/u },
    { name: "iphone", use: { ...devices["iPhone 15"], ...webkit }, grep: /@touch/u },
    { name: "ipad", use: { ...devices["iPad Pro 11 landscape"], ...webkit }, grep: /@touch/u },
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
    env: { ALLOCO_PORT: String(nodeOf(index).port) },
  })),
});
