/** Pins belong to the person, not the browser: another one shows them without a reload. */
import { expect, type Page } from "@playwright/test";

import { test } from "./harness.ts";

const pinButton = (page: Page, verb: "Pin" | "Unpin") =>
  page.getByRole("button", { name: `${verb} survival`, exact: false });

test("shows a project pinned in one browser in another, live", async ({ page, node, browser }) => {
  const elsewhere = await browser.newContext({ baseURL: node.url, storageState: node.session });
  const other = await elsewhere.newPage();
  try {
    await Promise.all([page.goto(node.orgPath), other.goto(node.orgPath)]);
    await expect(other.getByRole("link", { name: "survival" }).first()).toBeVisible();
    await expect(other.getByLabel("Pinned")).toHaveCount(0);

    await page.getByRole("link", { name: "survival" }).first().hover();
    await pinButton(page, "Pin").first().click();
    await expect(page.getByLabel("Pinned").first()).toBeVisible();
    await expect(other.getByLabel("Pinned").first()).toBeVisible();

    await page.reload();
    await expect(page.getByLabel("Pinned").first()).toBeVisible();
    await page.getByRole("link", { name: "survival" }).first().hover();
    await pinButton(page, "Unpin").first().click();
    await expect(other.getByLabel("Pinned")).toHaveCount(0);
  } finally {
    await elsewhere.close();
  }
});
