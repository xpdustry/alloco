/**
 * Shared Playwright helpers for deterministic visual, layout-stability, and reduced-motion checks
 * against the local fake node.
 */
import { type CDPSession, expect, type Locator, type Page } from "@playwright/test";

import { checkCompactControls } from "./compact.ts";
import { test as baseTest } from "./harness.ts";

export const test = baseTest.extend({ reducedMotion: "reduce" });

/** Whether something in `root`, or in what `within` finds there, moves or is about to. Runs in the page. */
const moves = (root: Element, within: string | null) => {
  const at = within === null ? root : root.querySelector(within);
  if (at === null) return false;
  // A fold or a sheet has no animation yet while it has its starting style, a frame or more.
  const starting = "[data-open][data-starting-style]";
  if (at.matches(starting) || at.querySelector(starting) !== null) return true;
  return at
    .getAnimations({ subtree: true })
    .some(
      ({ effect, playState }) =>
        playState !== "finished" && effect?.getComputedTiming().endTime !== Infinity,
    );
};

/** Waits until nothing in `root` moves. What runs now is not all: a busy page starts some of it late. */
export const atRest = (root: Locator, within: string | null = null) =>
  expect.poll(() => root.evaluate(moves, within), { message: "still moving" }).toBe(false);

/** Waits for pending spinners, web fonts, and two layout frames so measurements are deterministic. */
export const waitUntilSettled = async (page: Page) => {
  // A read that failed keeps a spinner at hand for when the connection is cut.
  const loading = page
    .locator('main [data-slot="spinner"], main [data-slot="untitled"], [data-arriving]')
    .and(page.locator(":not(.lost-read-wait > *)"));
  await expect(loading).toHaveCount(0, { timeout: 15_000 });
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  // A fold's chevron still turning is wider than at rest, and starts left of its row.
  await atRest(page.locator("html"), "main");
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
};

/** A finger on the screen, for what Playwright's `tap` cannot do. Chromium only. */
export const touchOn =
  (session: CDPSession) =>
  (type: "touchStart" | "touchMove" | "touchEnd", x = 0, y = 0) =>
    session.send("Input.dispatchTouchEvent", {
      type,
      touchPoints: type === "touchEnd" ? [] : [{ x, y }],
    });

/** Checks overflow, shell framing, and unexpected clipping inside `<main>`. */
export const assertCleanLayout = async (page: Page, label: string) => {
  const report = await page.evaluate(() => {
    const viewport = document.querySelector<HTMLElement>('main [data-slot="scroll-area-viewport"]');
    const wrapper = document.querySelector<HTMLElement>('[data-slot="sidebar-wrapper"]');
    const clipped: Array<{
      readonly tag: string;
      readonly text: string;
      readonly overflow: number;
    }> = [];
    for (const element of document.querySelectorAll<HTMLElement>(
      'main [data-slot="card"], main h1, main h2, main nav a, main nav button span',
    )) {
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
  expect(report.documentOverflow, `${label}: document horizontal overflow`).toBeLessThanOrEqual(1);
  expect(
    report.viewportOverflow,
    `${label}: main viewport horizontal overflow`,
  ).toBeLessThanOrEqual(1);
  expect(report.frameHeightDelta, `${label}: shell fills viewport frame`).toBeLessThanOrEqual(2);
  expect(report.clipped, `${label}: unexpected element clipping`).toEqual([]);
};

/** Checks that rounded cards stand off the page, that a phone's panes lie flat on it, and idle touch scrollbars. */
export const assertSurfaceConsistency = async (page: Page, label: string) => {
  await checkCompactControls(page);
  const surface = await page.evaluate(() => {
    const mobile = window.matchMedia("(max-width: 767px)").matches;
    const inset = document.querySelector<HTMLElement>('[data-slot="sidebar-inset"]');
    const insetBg = inset === null ? "" : getComputedStyle(inset).backgroundColor;
    const pageRoot = document.querySelector<HTMLElement>("[data-panel-page]");
    const visible = (selector: string) =>
      pageRoot === null
        ? []
        : [...pageRoot.querySelectorAll<HTMLElement>(selector)].filter(
            (el) => el.offsetParent !== null && el.getBoundingClientRect().height > 0,
          );
    const mismatchedCards = visible('[data-slot="card"]').flatMap((card) => {
      const { borderRadius: radius, backgroundColor: bg } = getComputedStyle(card);
      const flat = radius === "0px";
      const bad = flat ? !mobile || bg !== insetBg : bg === insetBg;
      return bad ? [{ radius, bg, expectedBg: insetBg }] : [];
    });
    const mismatchedTableHeaders = mobile
      ? visible("thead th").flatMap((cell) => {
          const bg = getComputedStyle(cell).backgroundColor;
          return bg !== insetBg
            ? [{ text: (cell.textContent ?? "").trim(), bg, expectedBg: insetBg }]
            : [];
        })
      : [];
    return { mismatchedCards, mismatchedTableHeaders };
  });
  expect(surface.mismatchedCards, `${label}: card surface style`).toEqual([]);
  expect(surface.mismatchedTableHeaders, `${label}: mobile sticky table header surface`).toEqual(
    [],
  );
};

/** How far a phone sheet's cross stands from the margin that its title starts on. */
const crossOffMargin = (dialog: Locator) =>
  dialog.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    const close = el.querySelector('[data-slot="dialog-close"] svg')?.getBoundingClientRect();
    const title = el.querySelector('[data-slot="dialog-title"]')?.getBoundingClientRect();
    return close === undefined || title === undefined || el.getAttribute("data-side") !== "bottom"
      ? 0
      : Math.round(rect.right - close.right - (title.left - rect.left));
  });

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
        // Chromium's keyboard lies over the page instead of shrinking the visual viewport.
        const keyboard = "virtualKeyboard" in navigator ? navigator.virtualKeyboard : null;
        const covered =
          document.documentElement.dataset["keyboardFollows"] !== undefined &&
          keyboard instanceof EventTarget &&
          "boundingRect" in keyboard &&
          keyboard.boundingRect instanceof DOMRectReadOnly
            ? keyboard.boundingRect.height
            : 0;
        const bottom = top + (view?.height ?? innerHeight) - covered;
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
  await expect.poll(() => crossOffMargin(dialog), "the cross stands on the margin").toBe(0);
};
