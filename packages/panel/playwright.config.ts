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
const FLEET = workers.map(fleetNodeOf);
const SHOWCASE = [BUSY, LIVELY, ...FLEET];

/**
 * Showcase nodes write months of history before the first test, which takes most of a minute, so each
 * suite starts only the nodes its tests need. `ALLOCO_E2E_SUITE` picks one. Without it all tests run.
 */
const FLEET_TESTS = "**/e2e/fleet/*.spec.ts";
// `fleet/` has an idle.spec.ts too.
const IDLE_TESTS = "**/e2e/idle.spec.ts";
const SEED = { globalSetup: "./e2e/fleet/seed.ts" };
const SUITES = {
  panel: { nodes: SMALL, config: { testIgnore: [FLEET_TESTS, IDLE_TESTS] } },
  fleet: { nodes: FLEET, config: { testMatch: FLEET_TESTS, ...SEED } },
  idle: { nodes: [BUSY, LIVELY], config: { testMatch: IDLE_TESTS } },
  all: { nodes: [...SMALL, ...SHOWCASE], config: SEED },
};
const name = process.env["ALLOCO_E2E_SUITE"] ?? "all";
const suite = Object.entries(SUITES).find(([each]) => each === name)?.[1];
if (suite === undefined)
  throw new Error(`ALLOCO_E2E_SUITE is "${name}". Use ${Object.keys(SUITES).join(", ")}.`);

export default defineConfig({
  testDir: "e2e",
  ...suite.config,
  workers: WORKERS,
  fullyParallel: true,
  forbidOnly: process.env["CI"] !== undefined,
  reporter: process.env["CI"] === undefined ? "list" : [["list"], ["github"]],
  use: {
    // Without its film strip, which takes a quarter of the time of every test, failed or not. The
    // snapshots before and after each action stay.
    trace: process.env["CI"]
      ? { mode: "retain-on-failure", screenshots: false, snapshots: true, sources: true }
      : "off",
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
    { name: "webkit", use: { ...devices["iPhone 15"], ...webkit }, grep: /@touch/u },
    {
      name: "firefox",
      use: { ...devices["Desktop Firefox"], viewport: { width: 1440, height: 900 } },
      grep: /@(?:idle|firefox)/u,
    },
  ],
  webServer: suite.nodes.map((node, index) => ({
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
