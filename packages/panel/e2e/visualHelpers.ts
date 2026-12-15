/**
 * Shared Playwright helpers for deterministic visual, layout-stability, and reduced-motion checks
 * against the local fake node.
 */
import {
  expect,
  test as base,
  type BrowserContextOptions,
  type Locator,
  type Page,
} from "@playwright/test";

import { checkCompactControls } from "./compact.ts";
import { nodeOf } from "./nodes.ts";

const ADMIN = { username: "admin", password: "alloco-fake-admin" };

/** Signed out, `/v1/me` answers `401`, which is not an unexpected failure. */
const isExpectedProbe = (url: string, status: number) => status === 401 && url.endsWith("/v1/me");

export const test = base.extend<
  { problems: Array<string> },
  { session: BrowserContextOptions["storageState"] }
>({
  // oxlint-disable-next-line no-empty-pattern -- Playwright requires destructuring for fixture declarations.
  baseURL: async ({}, use, testInfo) => use(nodeOf(testInfo.parallelIndex).url),
  session: [
    async ({ playwright }, use, workerInfo) => {
      const url = nodeOf(workerInfo.parallelIndex).url;
      const request = await playwright.request.newContext({ baseURL: url });
      const answer = await request.post("/v1/auth/login", {
        data: ADMIN,
        headers: { origin: url },
      });
      expect(answer.ok(), `${answer.status()} ${await answer.text()}`).toBe(true);
      const state = await request.storageState();
      await request.dispose();
      await use(state);
    },
    { scope: "worker" },
  ],
  storageState: async ({ session }, use) => use(session),
  reducedMotion: "reduce",
  problems: [
    async ({ page }, use) => {
      const problems: Array<string> = [];
      page.on("console", (message) => {
        const url = message.location().url;
        if (message.type() !== "error" || isExpectedProbe(url, 401)) return;
        problems.push(`console: ${message.text()} (${url})`);
      });
      page.on("pageerror", (error) => problems.push(`page: ${error.message}`));
      page.on("requestfailed", (request) => {
        const reason = request.failure()?.errorText ?? "";
        if (reason.includes("ERR_ABORTED")) return;
        problems.push(`request: ${request.url()} ${reason}`);
      });
      page.on("response", (response) => {
        if (response.status() >= 400 && !isExpectedProbe(response.url(), response.status())) {
          problems.push(
            `response: ${response.status()} ${response.request().method()} ${response.url()}`,
          );
        }
      });
      await use(problems);
      expect(problems).toEqual([]);
    },
    { auto: true },
  ],
});

export interface SeededPlaces {
  readonly orgId: string;
  readonly orgName: string;
  readonly orgPath: string;
  readonly projectPath: string;
  readonly serverPath: string;
}

/** Resolves the seeded organisation, project, and server paths from the worker's fake node. */
export const seededPlaces = async (page: Page): Promise<SeededPlaces> => {
  await page.goto("/");
  await expect(page.locator("main h1").first()).toBeVisible();
  return page.evaluate(async () => {
    const read = async <T>(path: string): Promise<T> => {
      const response = await fetch(path);
      if (!response.ok) throw new Error(`${response.status} ${path}`);
      return (await response.json()) as T;
    };
    const orgs = await read<{
      readonly organisations: ReadonlyArray<{ readonly id: string; readonly name: string }>;
    }>("/v1/orgs");
    const org = orgs.organisations[0];
    if (org === undefined) throw new Error("No seeded organisation found");
    const projects = await read<{
      readonly projects: ReadonlyArray<{ readonly id: string; readonly name: string }>;
    }>(`/v1/orgs/${org.id}/projects`);
    const project = projects.projects[0];
    if (project === undefined) throw new Error("No seeded project found");
    const units = await read<{
      readonly units: ReadonlyArray<{ readonly id: string; readonly name: string }>;
    }>(`/v1/projects/${project.id}/units`);
    const unit = units.units[0];
    if (unit === undefined) throw new Error("No seeded unit found");
    return {
      orgId: org.id,
      orgName: org.name,
      orgPath: `/o/${org.id}`,
      projectPath: `/o/${org.id}/projects/${project.id}`,
      serverPath: `/o/${org.id}/servers/${unit.id}`,
    };
  });
};

export const isCompactViewport = (page: Page) => (page.viewportSize()?.width ?? 1440) < 768;

/** Waits for web fonts, pending spinners, and two layout frames so measurements are deterministic. */
export const waitUntilSettled = async (page: Page) => {
  await page.evaluate(async () => {
    await document.fonts.ready;
  });
  await expect(page.locator('main [data-slot="spinner"], main [data-slot="skeleton"]')).toHaveCount(
    0,
    { timeout: 15_000 },
  );
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }),
  );
};

interface LayoutReport {
  readonly documentOverflow: number;
  readonly viewportOverflow: number;
  readonly frameHeightDelta: number;
  readonly clipped: ReadonlyArray<{
    readonly tag: string;
    readonly text: string;
    readonly overflow: number;
  }>;
}

/** Measures overflow, shell framing, and unexpected clipping inside `<main>`. */
const measureLayout = async (page: Page): Promise<LayoutReport> =>
  page.evaluate(() => {
    const viewport = document.querySelector<HTMLElement>('main [data-slot="scroll-area-viewport"]');
    const wrapper = document.querySelector<HTMLElement>('[data-slot="sidebar-wrapper"]');
    const clipped: Array<{
      readonly tag: string;
      readonly text: string;
      readonly overflow: number;
    }> = [];
    const candidates = document.querySelectorAll<HTMLElement>(
      'main [data-slot="card"], main h1, main h2, main [role="tab"], main nav button span',
    );
    for (const element of candidates) {
      if (element.clientWidth <= 0 || element.clientHeight <= 0) continue;
      const style = getComputedStyle(element);
      if (
        element.classList.contains("truncate") ||
        style.textOverflow === "ellipsis" ||
        style.overflowX === "auto" ||
        style.overflowX === "scroll" ||
        element.closest('[data-slot="tabs-strip"], [data-table-frame]') !== null
      ) {
        continue;
      }
      const overflow = element.scrollWidth - element.clientWidth;
      if (overflow > 2) {
        clipped.push({
          tag: element.tagName,
          text: (element.textContent ?? "").trim().slice(0, 40),
          overflow,
        });
      }
    }
    return {
      documentOverflow: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
      viewportOverflow:
        viewport === null ? 0 : Math.max(0, viewport.scrollWidth - viewport.clientWidth),
      frameHeightDelta:
        wrapper === null
          ? 0
          : Math.abs(Math.round(wrapper.getBoundingClientRect().height) - window.innerHeight),
      clipped: clipped.slice(0, 6),
    };
  });

export const assertCleanLayout = async (page: Page, label: string) => {
  const report = await measureLayout(page);
  expect(report.documentOverflow, `${label}: document horizontal overflow`).toBeLessThanOrEqual(1);
  expect(
    report.viewportOverflow,
    `${label}: main viewport horizontal overflow`,
  ).toBeLessThanOrEqual(1);
  expect(report.frameHeightDelta, `${label}: shell fills viewport frame`).toBeLessThanOrEqual(2);
  expect(report.clipped, `${label}: unexpected element clipping`).toEqual([]);
};

/** Checks desktop elevated card surfaces vs portrait continuous flat surfaces and idle touch scrollbars. */
export const assertSurfaceConsistency = async (page: Page, label: string) => {
  await checkCompactControls(page);
  const surface = await page.evaluate(() => {
    const mobile = window.matchMedia("(max-width: 767px)").matches;
    const coarse = window.matchMedia("(pointer: coarse)").matches;
    const inset = document.querySelector<HTMLElement>('[data-slot="sidebar-inset"]');
    const insetBg = inset === null ? "" : getComputedStyle(inset).backgroundColor;
    const pageRoot = document.querySelector<HTMLElement>("[data-panel-page]");
    const cards =
      pageRoot === null
        ? []
        : [...pageRoot.querySelectorAll<HTMLElement>('[data-slot="card"]')].filter(
            (card) => card.offsetParent !== null && card.getBoundingClientRect().height > 0,
          );
    const mismatchedCards = cards
      .filter((card) => {
        const style = getComputedStyle(card);
        if (mobile) return style.borderRadius !== "0px" || style.backgroundColor !== insetBg;
        return style.borderRadius === "0px" || style.backgroundColor === insetBg;
      })
      .map((card) => ({
        radius: getComputedStyle(card).borderRadius,
        bg: getComputedStyle(card).backgroundColor,
        expectedBg: insetBg,
      }));
    const headers =
      pageRoot === null
        ? []
        : [...pageRoot.querySelectorAll<HTMLElement>("thead th")].filter(
            (cell) => cell.offsetParent !== null && cell.getBoundingClientRect().height > 0,
          );
    const mismatchedTableHeaders = mobile
      ? headers
          .filter((cell) => getComputedStyle(cell).backgroundColor !== insetBg)
          .map((cell) => ({
            text: (cell.textContent ?? "").trim(),
            bg: getComputedStyle(cell).backgroundColor,
            expectedBg: insetBg,
          }))
      : [];
    const visibleIdleTouchScrollbars = coarse
      ? [...document.querySelectorAll<HTMLElement>('[data-slot="scroll-area-scrollbar"]')]
          .filter((bar) => !bar.hasAttribute("data-scrolling"))
          .map((bar) => Number.parseFloat(getComputedStyle(bar).opacity))
          .filter((opacity) => opacity > 0.01)
      : [];
    return { mismatchedCards, mismatchedTableHeaders, visibleIdleTouchScrollbars };
  });
  expect(surface.mismatchedCards, `${label}: card surface style`).toEqual([]);
  expect(surface.mismatchedTableHeaders, `${label}: mobile sticky table header surface`).toEqual(
    [],
  );
  expect(surface.visibleIdleTouchScrollbars, `${label}: idle touch scrollbar opacity`).toEqual([]);
};

export const boxOf = async (locator: Locator) => {
  const box = await locator.boundingBox();
  expect(box, "expected element to have a visible bounding box").not.toBeNull();
  return box!;
};

/** Portals sit outside main, so route checks alone cannot catch a broken form. */
export const checkTaskSurface = async (dialog: Locator) => {
  await expect(dialog).toBeVisible();
  await expect
    .poll(() =>
      dialog.evaluate((el) => {
        const phone = matchMedia("(width < 48rem)").matches;
        const rect = el.getBoundingClientRect();
        const view = visualViewport;
        const top = view?.offsetTop ?? 0;
        const bottom = top + (view?.height ?? innerHeight);
        const issues: string[] = [];
        if (!el.contains(document.activeElement)) issues.push("focus escaped");
        if (
          rect.left < -1 ||
          rect.right > innerWidth + 1 ||
          rect.top < top - 1 ||
          rect.bottom > bottom + 1
        )
          issues.push("outside viewport");
        if (phone) {
          if (
            el.getAttribute("data-side") !== "bottom" ||
            Math.abs(rect.bottom - bottom) > 1 ||
            Math.abs(rect.width - innerWidth) > 1
          )
            issues.push("detached sheet");
          for (const input of el.querySelectorAll(
            "textarea, input:not([aria-hidden=true],[type=hidden],[type=range],[type=checkbox],[type=radio])",
          )) {
            if (input.getClientRects().length && parseFloat(getComputedStyle(input).fontSize) < 16)
              issues.push("small editable text");
          }
        } else if (el.getAttribute("data-slot") !== "dialog-content")
          issues.push("unexpected desktop surface");
        for (const area of [el, ...el.querySelectorAll('[data-slot="scroll-area-viewport"]')]) {
          if (area.scrollWidth > area.clientWidth + 1) issues.push("horizontal overflow");
        }
        return issues;
      }),
    )
    .toEqual([]);
};

/** Simulates a mobile soft keyboard shrinking `window.visualViewport.height`, or restores it when `null`. */
export const setSimulatedKeyboardHeight = async (page: Page, height: number | null) => {
  await page.evaluate((nextHeight) => {
    const view = window.visualViewport;
    if (view === null) return;
    if (nextHeight === null) {
      Reflect.deleteProperty(view, "height");
    } else {
      Object.defineProperty(view, "height", { value: nextHeight, configurable: true });
    }
    view.dispatchEvent(new Event("resize"));
  }, height);
};

/** Where a section starts around its page tabs, and how tall each one-row card header in it is. */
const measureSection = async (page: Page) =>
  page.locator('main [data-slot="page-tabs"]').evaluate((tabs) => {
    // A pane or tab strip may sit inside a `display: contents` wrapper, which has no box of its own.
    const topOf = (element: Element): number =>
      getComputedStyle(element).display === "contents"
        ? Math.min(...[...element.children].map(topOf))
        : element.getClientRects().length === 0
          ? Number.POSITIVE_INFINITY
          : element.getBoundingClientRect().top;
    const bottomOf = (element: Element): number =>
      getComputedStyle(element).display === "contents"
        ? Math.max(...[...element.children].map(bottomOf))
        : element.getClientRects().length === 0
          ? Number.NEGATIVE_INFINITY
          : element.getBoundingClientRect().bottom;
    let anchor: Element = tabs;
    while (anchor.parentElement && getComputedStyle(anchor.parentElement).display === "contents") {
      anchor = anchor.parentElement;
    }
    const before: Array<Element> = [];
    for (
      let prev = anchor.previousElementSibling;
      prev !== null;
      prev = prev.previousElementSibling
    ) {
      before.push(prev);
    }
    const after: Array<Element> = [];
    for (let next = anchor.nextElementSibling; next !== null; next = next.nextElementSibling) {
      after.push(next);
    }
    const row = tabs.getBoundingClientRect();
    const asideOverflow = Math.max(
      0,
      ...[...tabs.children]
        .filter((child) => child.getClientRects().length > 0)
        .map((child) => {
          const rect = child.getBoundingClientRect();
          return Math.max(0, row.top - rect.top, rect.bottom - row.bottom);
        }),
    );
    const headers = document.querySelectorAll(
      'main [data-slot="header-bar"], main [data-slot="card-header"]:not(:has([data-slot="card-description"]))',
    );
    return {
      tabs: row.height,
      gapBefore: row.top - Math.max(...before.map(bottomOf)),
      gap: Math.min(...after.map(topOf)) - row.bottom,
      asideOverflow,
      headers: [...headers]
        .filter((header) => header.getClientRects().length > 0)
        .map((header) => header.getBoundingClientRect().height),
    };
  });

/**
 * Opens a section at wide desktop width (where wide `aside` pills render too) and checks that it
 * starts where every other one does, under a 48 px header on both mouse and touch screens.
 */
export const checkSection = async (page: Page, path: string) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(path);
  await expect(page.locator('main [data-slot="page-tabs"]')).toBeVisible();
  await waitUntilSettled(page);
  const section = await measureSection(page);
  expect.soft(section.tabs, `${path}: tabs row`).toBe(32);
  expect.soft(section.gapBefore, `${path}: space above the tabs`).toBeCloseTo(16, 1);
  expect.soft(section.gap, `${path}: space under the tabs`).toBeCloseTo(16, 1);
  expect.soft(section.asideOverflow, `${path}: tabs aside overflow`).toBeLessThanOrEqual(1);
  expect.soft(section.headers, `${path}: card headers`).toEqual(section.headers.map(() => 48));
  return section;
};
