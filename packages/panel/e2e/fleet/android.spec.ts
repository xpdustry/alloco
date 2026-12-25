import { expect, type Page } from "@playwright/test";

import { test } from "./harness.ts";
import { openMenu } from "./screens.ts";

test.use({ actionTimeout: 5_000, contextOptions: { reducedMotion: "reduce" } });

/**
 * Chromium sends Escape to the same `CloseWatcher` as Android's Back. Hiding the key from the page
 * leaves only the close request.
 */
const backCloses = (page: Page) =>
  page.addInitScript(() => {
    globalThis.addEventListener(
      "keydown",
      (event) => {
        if (event.key === "Escape") event.stopImmediatePropagation();
      },
      { capture: true },
    );
  });

const pressBack = (page: Page) => page.keyboard.press("Escape");

test("closes a menu on Android's Back and keeps the page @phone", async ({ page, node }) => {
  await backCloses(page);
  const { path } = await node.unit("survival");
  await page.goto(path);
  const menu = page.getByRole("menu");
  for (let round = 0; round < 2; round += 1) {
    await openMenu(page);
    await pressBack(page);
    await expect(menu).toHaveCount(0);
  }
  await expect(page).toHaveURL(new RegExp(`${path}$`, "u"));
});

test("closes a select on Android's Back, then the sheet around it @phone", async ({
  page,
  node,
}) => {
  await backCloses(page);
  const { path } = await node.unit("survival");
  await page.goto(`${path}/files`);
  await page.getByRole("button", { name: "Actions for config", exact: true }).click();
  await page.getByRole("menuitem", { name: "Compress…" }).click();
  const sheet = page.getByRole("dialog");
  await sheet.getByRole("combobox", { name: "Archive format" }).click();
  const options = page.getByRole("listbox");
  await expect(options).toBeVisible();
  await pressBack(page);
  await expect(options).toHaveCount(0);
  await expect(sheet).toBeVisible();
  await pressBack(page);
  await expect(sheet).toHaveCount(0);
  await expect(page).toHaveURL(/\/files$/u);
});

test("keeps the keyboard up when Send is tapped @phone", async ({ page, node }) => {
  const { path } = await node.unit("survival");
  await page.goto(`${path}/console`);
  const command = page.getByRole("textbox", { name: "Command" });
  await expect(command).toBeEnabled();
  await command.tap();
  await command.evaluate((field) => {
    field.addEventListener("blur", () => {
      field.dataset["blurred"] = "";
    });
  });
  for (const line of ["say first", "say second"]) {
    await command.fill(line);
    await page.getByRole("button", { name: "Send" }).tap();
    await expect(command).toHaveValue("");
    await expect(command).toBeFocused();
  }
  await expect(command).not.toHaveAttribute("data-blurred");
});

test("shows that a console is still empty @mobile", async ({ page, node }, { project }) => {
  const { path } = await node.create(`quiet-${project.name}`);
  await page.goto(`${path}/console`);
  const log = page.getByRole("log", { name: "Console output" });
  await expect(log.getByText("No output yet")).toBeInViewport({ ratio: 1 });
  expect(await log.evaluate(({ scrollTop }) => scrollTop)).toBe(0);
});
