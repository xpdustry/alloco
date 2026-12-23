// Drives the panel on the showcase fake node and takes Fleet on desktop and phone.
import type { Browser, BrowserContext, Page } from "@playwright/test";

import type { Shot } from "./layouts.ts";

export interface Viewports {
  readonly desktop: { readonly width: number; readonly height: number };
  readonly mobile: { readonly width: number; readonly height: number };
}

interface Pair {
  readonly desktop: Shot;
  readonly mobile: Shot;
}

const context = (browser: Browser, size: Viewports["desktop"], phone: boolean) =>
  browser
    .newContext({
      viewport: size,
      deviceScaleFactor: phone ? 3 : 2,
      isMobile: phone,
      hasTouch: phone,
    })
    .then(async (ctx) => {
      // Stored as the panel's theme menu stores it; public/boot.js applies it before first paint.
      await ctx.addInitScript(() => localStorage.setItem("alloco_theme", "obsidian"));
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

/** Fleet on desktop and phone, in Deep Obsidian, once every project has reported its servers. */
export const fleet = async (browser: Browser, url: string, viewports: Viewports): Promise<Pair> => {
  const contexts: BrowserContext[] = [];
  try {
    contexts.push(await context(browser, viewports.desktop, false));
    contexts.push(await context(browser, viewports.mobile, true));
    const [desktop, mobile] = await Promise.all(contexts.map((each) => each.newPage()));
    if (desktop === undefined || mobile === undefined) throw new Error("Two contexts, two pages");
    await Promise.all([desktop.goto(url), mobile.goto(url)]);
    await Promise.all([loaded(desktop), loaded(mobile)]);
    // Together, so live bars show the same moment on both.
    const [wide, narrow] = await Promise.all([shot(desktop, 2500), shot(mobile, 2500)]);
    return { desktop: wide, mobile: narrow };
  } finally {
    await Promise.all(contexts.map((each) => each.close()));
  }
};
