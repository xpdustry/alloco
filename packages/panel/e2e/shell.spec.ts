/**
 * The shell public/boot.js picks before first paint: which chrome each device wears, held while
 * someone types, and one tree across a change, so a draft survives it.
 */
import { expect, type BrowserContextOptions, type Page } from "@playwright/test";

import { test } from "./harness.ts";

const shell = (page: Page) => page.locator("html");

const touch = { hasTouch: true, isMobile: true };
const DEVICES: ReadonlyArray<readonly [string, BrowserContextOptions, "phone" | "desktop"]> = [
  ["an upright phone", { viewport: { width: 390, height: 844 }, ...touch }, "phone"],
  ["a phone on its side", { viewport: { width: 915, height: 412 }, ...touch }, "phone"],
  ["an iPad", { viewport: { width: 1194, height: 834 }, ...touch }, "desktop"],
  ["an upright iPad", { viewport: { width: 834, height: 1194 }, ...touch }, "desktop"],
  ["an iPad in split view", { viewport: { width: 507, height: 834 }, ...touch }, "phone"],
  ["a desktop", { viewport: { width: 1440, height: 900 } }, "desktop"],
  ["a short desktop window", { viewport: { width: 1280, height: 400 } }, "desktop"],
  ["a narrow desktop window", { viewport: { width: 700, height: 900 } }, "phone"],
];

test("gives each device the shell it calls for", async ({ browser, node }) => {
  for (const [device, options, expected] of DEVICES) {
    const context = await browser.newContext({
      ...options,
      baseURL: node.url,
      storageState: node.session,
    });
    const page = await context.newPage();
    await page.goto(node.orgPath);
    await expect(shell(page), device).toHaveAttribute("data-shell", expected);
    await context.close();
  }
});

test("keeps the iPad on the desktop, and phones on the phone @touch", async ({ page, node }) => {
  const phone = ["phone", "iphone"].includes(test.info().project.name);
  await page.goto(node.orgPath);
  await expect(shell(page)).toHaveAttribute("data-shell", phone ? "phone" : "desktop");
  await expect(page.locator("[data-phone-dock]")).toHaveCount(phone ? 1 : 0);
});

test("gives a phone on its side the dock, not the sidebar @phone", async ({ page, node }) => {
  await page.setViewportSize({ width: 915, height: 412 });
  await page.goto(node.orgPath);
  await expect(shell(page)).toHaveAttribute("data-shell", "phone");
  await expect(page.locator("[data-phone-dock]")).toBeVisible();
  await expect(page.getByRole("link", { name: "Fleet" }).first()).toBeVisible();
  await expect(page.locator('[data-slot="sidebar-container"]')).toHaveCount(0);
});

test("holds the shell while typing and keeps the draft through a resize", async ({
  page,
  node,
}) => {
  await page.goto(`${node.paperPath}/variables`);
  await page.getByRole("button", { name: "Add variable", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Add variable" });
  const value = dialog.getByLabel("Value", { exact: true });
  await value.fill("keep me");
  await page.setViewportSize({ width: 600, height: 900 });
  await expect(shell(page)).toHaveAttribute("data-shell", "desktop");
  await value.blur();
  await expect(shell(page)).toHaveAttribute("data-shell", "phone");
  await expect(value).toHaveValue("keep me");
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(shell(page)).toHaveAttribute("data-shell", "desktop");
  await expect(value).toHaveValue("keep me");
  await value.clear();
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
});

test("keeps an open Rename and its draft when a tablet window turns into a phone's", async ({
  browser,
  node,
}) => {
  const context = await browser.newContext({
    viewport: { width: 915, height: 720 },
    ...touch,
    baseURL: node.url,
    storageState: node.session,
  });
  const page = await context.newPage();
  await page.goto(node.paperPath);
  await page.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "Rename" }).click();
  const name = page.getByRole("dialog").getByRole("textbox");
  await name.fill("paper-draft");
  await page.setViewportSize({ width: 915, height: 412 });
  await name.blur();
  await expect(shell(page)).toHaveAttribute("data-shell", "phone");
  await expect(name).toHaveValue("paper-draft");
  await context.close();
});

test("forgets a phone's More on the desktop, so turning back keeps what was started there", async ({
  browser,
  node,
}) => {
  const context = await browser.newContext({
    viewport: { width: 915, height: 412 },
    ...touch,
    baseURL: node.url,
    storageState: node.session,
  });
  const page = await context.newPage();
  await page.goto(`${node.paperPath}/files`);
  await page
    .getByRole("button", { name: /\bmore\b/iu })
    .first()
    .click();
  await expect(page).toHaveURL(/\?more/u);
  await page.setViewportSize({ width: 915, height: 720 });
  await expect(shell(page)).toHaveAttribute("data-shell", "desktop");
  await page.getByRole("button", { name: "New", exact: true }).click();
  await page.getByRole("menuitem", { name: /New managed file/u }).click();
  const target = page.getByRole("dialog", { name: "New managed file" }).getByLabel("File path");
  await target.fill("/data/kept.properties");
  await page.setViewportSize({ width: 915, height: 412 });
  await target.blur();
  await expect(shell(page)).toHaveAttribute("data-shell", "phone");
  await expect(target).toHaveValue("/data/kept.properties");
  await context.close();
});
