/**
 * Deterministic visual regression checks against the fake node at desktop and portrait widths.
 * Covers overflow, alignment, surface consistency, layout stability, accessible reduced motion,
 * and small stable vector visual round-trips without brittle full-page OS font snapshots.
 */
import { expect } from "@playwright/test";

import {
  assertCleanLayout,
  assertSurfaceConsistency,
  boxOf,
  isCompactViewport,
  seededPlaces,
  setSimulatedKeyboardHeight,
  test,
  waitUntilSettled,
} from "./visualHelpers.ts";

test(
  "keeps core screens overflow-free, aligned, and surface-consistent",
  { tag: "@mobile" },
  async ({ page }) => {
    const places = await seededPlaces(page);
    const routes: ReadonlyArray<readonly [string, string]> = [
      ["home", places.orgPath],
      ["project", places.projectPath],
      ["server-overview", places.serverPath],
      ["server-files", `${places.serverPath}/files`],
      ["server-backups", `${places.serverPath}/backups`],
      ["server-settings", `${places.serverPath}/settings`],
      ["server-network", `${places.serverPath}/network`],
      ["server-access", `${places.serverPath}/access`],
      ["org-members", `${places.orgPath}/members`],
      ["org-roles", `${places.orgPath}/roles`],
      ["org-budget", `${places.orgPath}/budget`],
      ["org-settings", `${places.orgPath}/settings`],
      ["activity", `${places.orgPath}/history`],
      ["recipes", "/recipes"],
      ["account", "/account"],
      ["node-health", "/node"],
      ["node-system", "/node/system"],
      ["node-people", "/node/people"],
      ["not-found", "/missing-visual-route"],
    ];

    for (const [name, path] of routes) {
      await page.goto(path);
      await waitUntilSettled(page);
      await assertCleanLayout(page, name);
      await assertSurfaceConsistency(page, name);
    }

    // Exercise the narrower width class in each project (1024px desktop, 320px portrait phone).
    const narrow = isCompactViewport(page)
      ? { width: 320, height: 710 }
      : { width: 1024, height: 900 };
    await page.setViewportSize(narrow);
    for (const [name, path] of [
      ["narrow-home", places.orgPath],
      ["narrow-server-settings", `${places.serverPath}/settings`],
      ["narrow-org-members", `${places.orgPath}/members`],
      ["narrow-node-system", "/node/system"],
      ["narrow-account", "/account"],
    ] as const) {
      await page.goto(path);
      await waitUntilSettled(page);
      await assertCleanLayout(page, `${name}-${narrow.width}`);
      await assertSurfaceConsistency(page, `${name}-${narrow.width}`);
    }
  },
);

test(
  "preserves layout stability across filter typing, section switches, and dialogs",
  { tag: "@mobile" },
  async ({ page }) => {
    const places = await seededPlaces(page);

    // QuickFilter must not shift vertically when typing reveals the clear button.
    await page.goto(`${places.orgPath}/history`);
    await waitUntilSettled(page);
    const filterInput = page.getByRole("textbox", { name: "Search activity" });
    const filterGroup = filterInput.locator("xpath=ancestor::*[@data-slot='input-group'][1]");
    const emptyBox = await boxOf(filterGroup);
    await filterInput.fill("survival");
    const filledBox = await boxOf(filterGroup);
    expect(
      Math.abs(filledBox.height - emptyBox.height),
      "QuickFilter height stability",
    ).toBeLessThanOrEqual(1);
    await page.getByRole("button", { name: "Clear filter" }).click();
    const clearedBox = await boxOf(filterGroup);
    expect(
      Math.abs(clearedBox.height - emptyBox.height),
      "QuickFilter cleared height",
    ).toBeLessThanOrEqual(1);

    // Server header stays vertically stable across section navigation.
    await page.goto(`${places.serverPath}/settings`);
    await waitUntilSettled(page);
    const heading = page.locator("main h1").first();
    const settingsHeading = await boxOf(heading);
    await page.goto(`${places.serverPath}/network`);
    await waitUntilSettled(page);
    const networkHeading = await boxOf(heading);
    expect(
      Math.abs(networkHeading.y - settingsHeading.y),
      "server heading y stability",
    ).toBeLessThanOrEqual(2);

    // Dialog fits cleanly inside viewport and stays above a simulated mobile keyboard.
    await page.goto(`${places.serverPath}/access`);
    await waitUntilSettled(page);
    await page.getByRole("button", { name: "Invite", exact: true }).first().click();
    const dialog = page.getByRole("dialog").first();
    await expect(dialog).toBeVisible();
    // Visibility precedes the end of the opening zoom. Wait for the final bounds,
    // including the translate transform used to centre the dialog.
    await dialog.evaluate(async (el) => {
      await Promise.all(el.getAnimations().map((animation) => animation.finished));
    });
    const viewport = page.viewportSize()!;
    const dialogBox = await boxOf(dialog);
    expect(dialogBox.x).toBeGreaterThanOrEqual(0);
    expect(dialogBox.y).toBeGreaterThanOrEqual(0);
    expect(dialogBox.x + dialogBox.width).toBeLessThanOrEqual(viewport.width + 1);
    expect(dialogBox.y + dialogBox.height).toBeLessThanOrEqual(viewport.height + 1);

    if (isCompactViewport(page)) {
      await page.setViewportSize({ width: 320, height: 710 });
      await waitUntilSettled(page);
      await setSimulatedKeyboardHeight(page, 450);
      await expect(page.locator("html")).toHaveCSS("--visible-height", "450px");
      await waitUntilSettled(page);
      const keyboardDialogBox = await boxOf(dialog);
      expect(keyboardDialogBox.y + keyboardDialogBox.height).toBeLessThanOrEqual(450.5);
      await setSimulatedKeyboardHeight(page, null);
    }
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
  },
);

test(
  "honours reduced motion and keeps small vector brand visuals stable",
  { tag: "@mobile" },
  async ({ page }) => {
    const places = await seededPlaces(page);
    await page.goto(places.orgPath);
    await waitUntilSettled(page);

    if (isCompactViewport(page)) {
      // Open the mobile sidebar sheet and verify reduced-motion disables slide transitions.
      await page.goto("/account");
      await waitUntilSettled(page);
      await page.getByRole("button", { name: "Toggle Sidebar" }).click();
      const sheet = page.locator('[data-slot="sidebar"][data-mobile="true"]');
      await expect(sheet).toBeVisible();
      const sheetMotion = await sheet.evaluate((node) => {
        const style = getComputedStyle(node);
        return { property: style.transitionProperty, duration: style.transitionDuration };
      });
      expect(sheetMotion.property === "none" || sheetMotion.duration === "0s").toBe(true);

      const logo = sheet.locator('[data-slot="alloco-logo"]');
      await expect(logo).toBeVisible();
      const brandColors = await logo.evaluate((node) =>
        [...node.querySelectorAll('[data-part="mark"] path')].map(
          (path) => getComputedStyle(path).fill,
        ),
      );
      expect(brandColors).toEqual(["rgb(250, 248, 245)", "rgb(251, 146, 60)", "rgb(74, 222, 128)"]);

      await page.keyboard.press("Escape");
      await expect(sheet).toBeHidden();
      return;
    }

    // Desktop: verify sidebar & wordmark respect reduced motion and round-trip identically.
    const sidebarGap = page.locator('[data-slot="sidebar-gap"]');
    const sidebarContainer = page.locator('[data-slot="sidebar-container"]');
    await expect(sidebarGap).toBeAttached();
    await expect(sidebarContainer).toBeVisible();
    const motion = await page.evaluate(() => {
      const disabled = (selector: string) => {
        const node = document.querySelector<HTMLElement>(selector);
        if (node === null) return false;
        const style = getComputedStyle(node);
        return style.transitionProperty === "none" || style.transitionDuration === "0s";
      };
      return {
        gap: disabled('[data-slot="sidebar-gap"]'),
        container: disabled('[data-slot="sidebar-container"]'),
        logo: disabled('[data-slot="alloco-logo"]'),
      };
    });
    expect(motion).toEqual({ gap: true, container: true, logo: true });

    // Small non-text SVG visual stability: wordmark round-trip open -> collapsed -> open.
    const logo = page.locator('[data-slot="alloco-logo"]').first();
    await expect(logo).toHaveAttribute("data-open", "true");
    const openBox = await boxOf(logo);
    expect(Math.abs(openBox.width / openBox.height - 246 / 64)).toBeLessThan(0.15);
    const openBefore = await logo.screenshot({ animations: "disabled" });

    const toggle = page.getByRole("button", { name: "Toggle Sidebar" });
    await toggle.click();
    await expect(logo).toHaveAttribute("data-open", "false");
    const collapsedBox = await boxOf(logo);
    expect(Math.abs(collapsedBox.width - collapsedBox.height)).toBeLessThanOrEqual(2);

    await toggle.click();
    await expect(logo).toHaveAttribute("data-open", "true");
    await waitUntilSettled(page);
    const openAfter = await logo.screenshot({ animations: "disabled" });
    expect(
      Buffer.compare(openBefore, openAfter),
      "wordmark pixels match after sidebar round-trip",
    ).toBe(0);

    // Verify dialog & command palette overlays suppress animations under reduced motion.
    await page
      .locator("header")
      .getByRole("button", { name: /^Search/u })
      .click();
    const dialogContent = page.locator('[data-slot="dialog-content"]').first();
    await expect(dialogContent).toBeVisible();
    const dialogAnim = await dialogContent.evaluate((node) => getComputedStyle(node).animationName);
    expect(dialogAnim).toBe("none");
    await page.keyboard.press("Escape");
    await expect(dialogContent).toBeHidden();
  },
);
