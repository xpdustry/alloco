// Drives the panel on the showcase fake node and takes each screen on desktop and phone.
import type { Browser, BrowserContext, Page } from "@playwright/test";

import type { Shot } from "./layouts.ts";
import type { Palette } from "./print.ts";

export interface Viewports {
  readonly desktop: { readonly width: number; readonly height: number };
  readonly mobile: { readonly width: number; readonly height: number };
}

interface Pair {
  readonly desktop: Shot;
  readonly mobile: Shot;
}

const CONFIG = "/data/config/distributor/config.yaml";

const context = (browser: Browser, palette: Palette, size: Viewports["desktop"], phone: boolean) =>
  browser
    .newContext({
      viewport: size,
      deviceScaleFactor: phone ? 3 : 2,
      isMobile: phone,
      hasTouch: phone,
    })
    .then(async (ctx) => {
      // Stored as the panel's theme menu stores it; public/theme.js applies it before first paint.
      await ctx.addInitScript((theme) => localStorage.setItem("alloco_theme", theme), palette);
      return ctx;
    });

const shot = async (page: Page, settle: number): Promise<Shot> => {
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.waitForTimeout(settle);
  const png = await page.screenshot();
  const size = page.viewportSize();
  if (size === null) throw new Error("Pages here always have a viewport");
  return { src: `data:image/png;base64,${png.toString("base64")}`, ...size };
};

/** The first link whose text starts with `name`: sidebar rows end with a count. */
const linkTo = async (page: Page, name: string) => {
  const href = await page
    .locator("a", { hasText: new RegExp(`^${name}`, "u") })
    .first()
    .getAttribute("href");
  if (href === null) throw new Error(`No link to ${name}`);
  return href;
};

/** Wide windows show the range as pills; narrow ones and phones fold it into a select. */
const lastMinute = async (page: Page) => {
  const range = page.getByLabel("Time range").locator("visible=true").first();
  await range.waitFor({ timeout: 30_000 });
  if ((await range.getAttribute("role")) === "group") {
    await range.getByRole("button", { name: "1m", exact: true }).click();
    return;
  }
  await range.click();
  await page.getByRole("option", { name: "1m", exact: true }).click();
};

/** Fleet once every project has reported its servers: the header counts them while some load. */
const loaded = async (page: Page) => {
  await page
    .getByText(/running/u)
    .first()
    .waitFor({ timeout: 60_000 });
  await page
    .getByText(/Loading servers|still loading/u)
    .first()
    .waitFor({ state: "hidden", timeout: 60_000 });
};

/** The config file once its editor holds it. */
const opened = (page: Page) =>
  page.getByLabel(`Contents of ${CONFIG}`).first().waitFor({ timeout: 30_000 });

const say = async (page: Page, command: string) => {
  await page.getByPlaceholder("Type a command").click();
  await page.keyboard.type(command, { delay: 15 });
  await page.keyboard.press("Enter");
};

/** The panel on the showcase node, opened on the Mindustry survival server its screens show. */
export const openPanel = async (browser: Browser, url: string) => {
  const ctx = await browser.newContext();
  const server = await (async () => {
    try {
      const page = await ctx.newPage();
      await page.goto(url);
      await page.waitForTimeout(2500);
      await page.goto(url + (await linkTo(page, "mindustry")));
      await page.waitForTimeout(2000);
      return await linkTo(page, "survival");
    } finally {
      await ctx.close();
    }
  })();

  /** Both devices on one screen, in one palette; `act` runs once both have loaded it. */
  const pair = async (
    palette: Palette,
    viewports: Viewports,
    path: string,
    act: (desktop: Page, mobile: Page) => Promise<void>,
    settle: number,
  ): Promise<Pair> => {
    const contexts: BrowserContext[] = [];
    try {
      contexts.push(await context(browser, palette, viewports.desktop, false));
      contexts.push(await context(browser, palette, viewports.mobile, true));
      const [desktop, mobile] = await Promise.all(contexts.map((each) => each.newPage()));
      if (desktop === undefined || mobile === undefined) throw new Error("Two contexts, two pages");
      await Promise.all([desktop.goto(url + path), mobile.goto(url + path)]);
      await desktop.waitForTimeout(2500);
      await act(desktop, mobile);
      // Together, so live charts and consoles show the same moment on both.
      const [wide, narrow] = await Promise.all([shot(desktop, settle), shot(mobile, settle)]);
      return { desktop: wide, mobile: narrow };
    } finally {
      await Promise.all(contexts.map((each) => each.close()));
    }
  };

  return {
    fleet: (viewports: Viewports) =>
      pair(
        "obsidian",
        viewports,
        "/",
        async (desktop, mobile) => {
          await Promise.all([loaded(desktop), loaded(mobile)]);
        },
        2500,
      ),
    overview: (palette: Palette, viewports: Viewports) =>
      pair(
        palette,
        viewports,
        server,
        async (desktop, mobile) => {
          await Promise.all([lastMinute(desktop), lastMinute(mobile)]);
        },
        3500,
      ),
    files: (palette: Palette, viewports: Viewports) =>
      pair(
        palette,
        viewports,
        `${server}/files?file=${encodeURIComponent(CONFIG)}`,
        async (desktop, mobile) => {
          await Promise.all([opened(desktop), opened(mobile)]);
        },
        3000,
      ),
    /** Commands from both devices, then enough chatter to lift their replies to mid-screen. */
    console: (palette: Palette, viewports: Viewports) =>
      pair(
        palette,
        viewports,
        `${server}/console`,
        async (desktop, mobile) => {
          await say(desktop, "say Restarting after wave 40, save your blocks!");
          await desktop.waitForTimeout(700);
          await say(desktop, "status");
          await desktop.waitForTimeout(1500);
          await say(mobile, "say gg all, map vote after this wave");
          await desktop.waitForTimeout(14_000);
        },
        500,
      ),
  };
};
