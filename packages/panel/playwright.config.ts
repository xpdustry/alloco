import { defineConfig, devices } from "@playwright/test";

import { BUSY, fleetNodeOf, LIVELY, nodeOf, WORKERS } from "./e2e/nodes.ts";

/**
 * WebKit needs system libraries some hosts lack. Point this at a Playwright server that has them,
 * such as `playwright run-server` in the matching mcr.microsoft.com/playwright image.
 */
const WEBKIT_SERVER = process.env["ALLOCO_E2E_WEBKIT_SERVER"];
const webkit = WEBKIT_SERVER === undefined ? {} : { connectOptions: { wsEndpoint: WEBKIT_SERVER } };

const workers = Array.from({ length: WORKERS }, (_, index) => index);
const SMALL = workers.map(nodeOf);
const SHOWCASE = [BUSY, LIVELY, ...workers.map(fleetNodeOf)];

export default defineConfig({
  testDir: "e2e",
  globalSetup: "./e2e/fleet/seed.ts",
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
    // Untagged tests run on desktop, @phone on a phone, @mobile on both. @touch runs on both
    // phones below: the pointer, not the width, decides how large a target is.
    { name: "phone", use: { ...devices["Pixel 7"] }, grep: /@(?:mobile|phone|touch)/u },
    { name: "iphone", use: { ...devices["iPhone 15"], ...webkit }, grep: /@touch/u },
    {
      name: "firefox",
      use: { ...devices["Desktop Firefox"], viewport: { width: 1440, height: 900 } },
      grep: /@(?:idle|firefox)/u,
    },
    {
      name: "firefox-phone",
      use: { ...devices["Desktop Firefox"], viewport: { width: 412, height: 860 }, hasTouch: true },
      grep: /(?=.*@mobile)(?=.*@firefox)/u,
    },
  ],
  webServer: [...SMALL, ...SHOWCASE].map((node, index) => ({
    command:
      index === 0
        ? "bun run build && exec bun ../labs/src/ServeFake.ts"
        : "exec bun ../labs/src/ServeFake.ts",
    // A showcase node answers before it has written its months of history: it says who to sign in
    // as once it has. Playwright goes on at the first of `url` and `wait`, so it has only the line.
    ...(SHOWCASE.includes(node)
      ? { wait: { stdout: /sign in as/u } }
      : { url: `${node.url}/api/live` }),
    timeout: 180_000,
    reuseExistingServer: false,
    gracefulShutdown: { signal: "SIGTERM" as const, timeout: 5_000 },
    env: {
      ALLOCO_PORT: String(node.port),
      ...(SHOWCASE.includes(node) ? { ALLOCO_FAKE_SEED: "showcase" } : {}),
    },
  })),
});
