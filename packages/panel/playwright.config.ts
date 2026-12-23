import { defineConfig, devices } from "@playwright/test";

import { BUSY, LIVELY, nodeOf, WORKERS } from "./e2e/nodes.ts";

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
    // Untagged tests run on desktop, @phone on a phone, @mobile on both. @touch runs on both
    // phones below: the pointer, not the width, decides how large a target is.
    { name: "phone", use: { ...devices["Pixel 7"] }, grep: /@(?:mobile|phone|touch)/u },
    { name: "iphone", use: { ...devices["iPhone 15"], ...webkit }, grep: /@touch/u },
    // What the panel does left alone, where it costs most: Firefox pays three times what Chromium
    // does for a render nobody sees.
    {
      name: "firefox",
      use: { ...devices["Desktop Firefox"], viewport: { width: 1440, height: 900 } },
      grep: /@idle/u,
    },
  ],
  // The built panel served by the node over fakes (`pnpm serve:fake`), on loopback only. Started
  // one after another: the first builds the panel the others serve.
  webServer: [...Array.from({ length: WORKERS }, (_, index) => nodeOf(index)), BUSY, LIVELY].map(
    (node, index) => {
      const full = node === BUSY || node === LIVELY;
      return {
        command:
          index === 0
            ? "pnpm build && exec node ../server/src/app/ServeFake.ts"
            : "exec node ../server/src/app/ServeFake.ts",
        // The busy node answers before it has written its months of history: it says who to sign in
        // as once it has, and nothing changes on it after. Playwright goes on at the first of `url`
        // and `wait`, so the busy node has only the line to wait on.
        ...(full ? { wait: { stdout: /sign in as/u } } : { url: `${node.url}/v1/healthz` }),
        timeout: 180_000,
        reuseExistingServer: false,
        gracefulShutdown: { signal: "SIGTERM" as const, timeout: 5_000 },
        env: {
          ALLOCO_PORT: String(node.port),
          ...(full ? { ALLOCO_FAKE_SEED: "showcase" } : {}),
        },
      };
    },
  ),
});
