import { expect, type Page } from "@playwright/test";

import { test } from "./harness.ts";
import { openTab } from "./screens.ts";

const row = (page: Page, file: string) => page.locator(`[data-mod="${file}"]`);

const pick = async (page: Page, file: string, action: string) => {
  await row(page, file)
    .getByRole("button", { name: /^Actions for/u })
    .click();
  await page.getByRole("menuitem", { name: action }).click();
};

test("installs, turns off and removes mods, asks once for a file added by hand, and keeps focus @mobile @firefox", async ({
  page,
  node,
  refusals,
}) => {
  // Each project changes its own server, since projects may share a node.
  const { id, path } = await node.unit(
    /phone/u.test(test.info().project.name) ? "pvp" : "survival",
  );
  refusals.push({ method: "POST", path: `/v1/units/${id}/mods/changes`, status: 409 });
  await page.goto(path);
  await openTab(page, "Mods");
  await expect(row(page, "aurora-labs-frontier-turrets.jar")).toContainText("Players need it");
  await expect(page.getByText("Players need the content mods too")).toBeVisible();

  await page.getByRole("button", { name: "Browse mods" }).first().click();
  const sheet = page.getByRole("dialog", { name: "Browse mods" });
  await expect(sheet.getByText("From the Mindustry mod list on GitHub.")).toHaveCount(1);
  await expect(sheet.getByText("Needs build 999")).toBeVisible();
  await sheet.getByRole("button", { name: "Install Sector Tools" }).click();
  await expect(sheet.getByText(/needs game build 999/u)).toBeVisible();
  await sheet.getByRole("button", { name: "Install Conveyor Plus" }).click();
  await expect(sheet.getByRole("button", { name: "Conveyor Plus is installed" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0);

  const zip = "ironleaf-conveyor-plus.zip";
  await expect(row(page, zip)).toContainText("1.8.1");
  await expect(row(page, zip).locator("img")).toHaveAttribute("data-icon", "loaded");
  await expect(page.getByText("The mods folder changed since the server started")).toBeVisible();

  await pick(page, zip, "Turn off");
  await expect(row(page, `${zip}.disabled`)).toContainText("Off");
  await expect(row(page, `${zip}.disabled`)).not.toContainText("Players need it");
  await expect(
    row(page, `${zip}.disabled`).getByRole("button", { name: /^Actions for/u }),
  ).toBeFocused();
  await pick(page, `${zip}.disabled`, "Remove…");
  const confirm = page.getByRole("alertdialog");
  await expect(confirm).not.toContainText("cannot download this file again");
  await expect(confirm).not.toContainText("keeps running it");
  await confirm.getByRole("button", { name: "Remove" }).click();
  await expect(row(page, `${zip}.disabled`)).toHaveCount(0);

  await pick(page, "distributor.jar", "Remove…");
  await expect(confirm).toContainText("Alloco cannot download this file again.");
  await expect(confirm).toContainText("The server keeps running it until the next restart.");
  await confirm.getByRole("button", { name: "Remove" }).click();
  await expect(row(page, "distributor.jar")).toHaveCount(0);

  await page.getByRole("button", { name: "Check for updates" }).click();
  await expect(page.getByText("No newer versions in the mod list.")).toBeVisible();
  await expect(page.getByRole("link", { name: "Add your own file" })).toHaveAttribute(
    "href",
    /files\?path=%2Fdata%2Fconfig%2Fmods/u,
  );
});
