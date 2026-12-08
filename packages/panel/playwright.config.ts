import { defineConfig, devices } from "@playwright/test";

/**
 * The built panel served by the node over fakes (`pnpm serve:fake`), on loopback only;
 * `ALLOCO_E2E_PORT` moves it off 4180 where another node already listens there.
 */
const PORT = Number(process.env["ALLOCO_E2E_PORT"] ?? 4180);

export default defineConfig({
  testDir: "e2e",
  // One seeded node: flows change its servers and files, so they run one after another.
  workers: 1,
  fullyParallel: false,
  forbidOnly: process.env["CI"] !== undefined,
  reporter: process.env["CI"] === undefined ? "list" : [["list"], ["github"]],
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    trace: "retain-on-failure",
  },
  projects: [
    {
      name: "desktop",
      use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } },
    },
    { name: "phone", use: { ...devices["Pixel 7"] } },
  ],
  webServer: {
    command: "pnpm --dir ../.. serve:fake",
    url: `http://127.0.0.1:${PORT}/v1/healthz`,
    timeout: 180_000,
    reuseExistingServer: process.env["CI"] === undefined,
    env: { ALLOCO_PORT: String(PORT) },
  },
});
