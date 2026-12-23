// The README's screenshot, from scratch: `pnpm screenshots` at the repo root. It builds the
// panel, serves it from the showcase fake node on loopback, takes Fleet on desktop and phone,
// composes it, and writes .github/assets/screenshots/fleet.webp.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

import { chromium, type Browser } from "@playwright/test";

import { fleet as shootFleet, type Viewports } from "./capture.ts";
import { fleet, type Layout } from "./layouts.ts";

const ROOT = new URL("../", import.meta.url);
const OUT = new URL(".github/assets/screenshots/", ROOT);
const PORT = Number(process.env["ALLOCO_PORT"] ?? 4199);
const ORIGIN = `http://127.0.0.1:${PORT}`;

const VIEWPORTS: Viewports = {
  desktop: { width: 1440, height: 900 },
  mobile: { width: 402, height: 812 },
};

const stop = async (node: NodeChildProcess.ChildProcess) => {
  if (node.exitCode !== null || node.signalCode !== null) return;
  const exited = new Promise((resolve) => node.once("exit", resolve));
  node.kill("SIGTERM");
  await exited;
};

/** How long the seeded servers run before the shot, so Fleet shows live CPU instead of 0%. */
const WARM_UP = 30_000;

/** The showcase fake node, once its seed has finished: it serves the panel well before that. */
const serve = async () => {
  const node = NodeChildProcess.spawn(process.execPath, ["packages/server/src/app/ServeFake.ts"], {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "inherit"],
    env: {
      ...process.env,
      ALLOCO_PORT: String(PORT),
      ALLOCO_DEV_AUTO_LOGIN: "true",
      ALLOCO_FAKE_SEED: "showcase",
      // The seed's announcement is what says it's done; a quieter inherited level would hide it.
      ALLOCO_LOG_LEVEL: "info",
    },
  });
  try {
    let timeout: NodeJS.Timeout | undefined;
    await new Promise<void>((resolve, reject) => {
      timeout = setTimeout(
        () => reject(new Error("The fake node never finished seeding")),
        300_000,
      );
      let log = "";
      const watch = (chunk: Buffer) => {
        log += chunk.toString();
        // Announced once the seed, months of history included, has been written.
        if (!log.includes("alloco (fake) on")) return;
        node.stdout.off("data", watch);
        resolve();
      };
      node.stdout.on("data", watch);
      node.once("error", reject);
      node.once("exit", (code, signal) =>
        reject(new Error(`The fake node exited with ${signal ?? code} before it was seeded`)),
      );
    }).finally(() => clearTimeout(timeout));
  } catch (error) {
    await stop(node);
    throw error;
  }
  // Keep draining its log, or the pipe fills and the node stalls.
  node.stdout.resume();
  console.log(`Seeded; letting the servers warm up for ${WARM_UP / 1000}s`);
  await new Promise((resolve) => setTimeout(resolve, WARM_UP));
  return node;
};

/** Renders a layout at 2× and encodes it as WebP with the browser's own encoder. */
const render = async (browser: Browser, layout: Layout) => {
  const page = await browser.newPage({
    viewport: { width: layout.width, height: layout.height },
    deviceScaleFactor: 2,
  });
  try {
    await page.setContent(layout.html, { waitUntil: "load" });
    const png = (await page.screenshot({ omitBackground: true })).toString("base64");
    const webp = await page.evaluate(async (data) => {
      const image = new Image();
      image.src = `data:image/png;base64,${data}`;
      await image.decode();
      const canvas = new OffscreenCanvas(image.naturalWidth, image.naturalHeight);
      canvas.getContext("2d")?.drawImage(image, 0, 0);
      const blob = await canvas.convertToBlob({ type: "image/webp", quality: 0.9 });
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let binary = "";
      for (const byte of bytes) binary += String.fromCharCode(byte);
      return btoa(binary);
    }, png);
    return Buffer.from(webp, "base64");
  } finally {
    await page.close();
  }
};

// CHROMIUM points at a system Chromium where Playwright's own build won't run (NixOS, say).
// Launched first, so a missing browser fails before minutes of seeding.
const browser = await chromium.launch({
  args: ["--hide-scrollbars"],
  ...(process.env["CHROMIUM"] === undefined ? {} : { executablePath: process.env["CHROMIUM"] }),
});
try {
  const node = await serve();
  try {
    const home = await shootFleet(browser, ORIGIN, VIEWPORTS);
    const layout = fleet(home.desktop, home.mobile);
    NodeFS.writeFileSync(new URL("fleet.webp", OUT), await render(browser, layout));
    console.log(`fleet.webp ${layout.width * 2}×${layout.height * 2}`);
  } finally {
    await stop(node);
  }
} finally {
  await browser.close();
}
