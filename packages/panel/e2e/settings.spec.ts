/** Desktop Settings: it takes over the sidebar's slot, and leaves for wherever it was opened from. */
import { expect, type Page } from "@playwright/test";

import { test } from "./harness.ts";

const rail = (page: Page) => page.getByRole("navigation", { name: "Settings" });
/** Settings in the app's sidebar, not a server's own Settings tab. */
const entry = (page: Page) =>
  page.locator('[data-sidebar-panel="app"]').getByRole("link", { name: /^Settings/u });

/** Runs `act` in the page, then reads where the content starts on every frame of the slide. */
const slotDuring = (page: Page, act: "enter" | "leave") =>
  page.evaluate(async (way) => {
    const target =
      way === "enter"
        ? document.querySelector<HTMLElement>(
            '[data-sidebar-panel="app"] [data-slot="sidebar-footer"] a',
          )
        : document.querySelector<HTMLElement>('[aria-label="Leave Settings"]');
    target?.click();
    const seen = new Set<number>();
    const until = performance.now() + 500;
    while (performance.now() < until) {
      seen.add(document.querySelector('[data-slot="sidebar-inset"]')!.getBoundingClientRect().x);
      await new Promise(requestAnimationFrame);
    }
    return [...seen];
  }, act);

test("swaps the sidebar for Settings without moving the page, and leaves for where it was opened", async ({
  page,
  node,
}) => {
  await page.goto(node.paperPath);
  await expect(entry(page)).toBeVisible();
  expect(await slotDuring(page, "enter")).toEqual([256]);
  await expect(entry(page)).toBeHidden();
  await rail(page)
    .getByRole("link", { name: /^Members/u })
    .click();
  await expect(page).toHaveURL(/\/members$/u);
  await rail(page).getByRole("link", { name: "Logs", exact: true }).click();
  await expect(page).toHaveURL(/\/node\/logs$/u);
  expect(await slotDuring(page, "leave")).toEqual([256]);
  await expect(page).toHaveURL(/\/servers\//u);
  await expect(rail(page)).toBeHidden();
  await expect(entry(page)).toBeVisible();
});

test("gives Escape to a filter, then a dialog or menu, then Settings", async ({ page, node }) => {
  await page.goto(node.paperPath);
  await entry(page).click();
  await rail(page).getByRole("link", { name: "Activity", exact: true }).click();
  const filter = page.getByRole("main").getByRole("textbox", { name: "Search activity" });
  await filter.fill("server");
  await page.keyboard.press("Control+k");
  await expect(page.getByRole("dialog", { name: "Search" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Search" })).toHaveCount(0);
  await expect(filter).toHaveValue("server");
  await filter.press("Escape");
  await expect(filter).toHaveValue("");
  await expect(rail(page)).toBeVisible();
  await filter.press("Escape");
  await expect(filter).not.toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(/\/servers\//u);
});

test("asks before Escape drops unsaved settings", async ({ page, node }) => {
  await page.goto(node.paperPath);
  await entry(page).click();
  const name = page.getByRole("main").getByLabel("Name", { exact: true });
  await name.fill("renamed");
  await name.press("Escape");
  await page.keyboard.press("Escape");
  const asks = page.getByRole("alertdialog");
  await expect(asks).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(asks).toBeHidden();
  await expect(name).toHaveValue("renamed");
  await name.press("Escape");
  await page.keyboard.press("Escape");
  await asks.getByRole("button", { name: "Discard changes" }).click();
  await expect(page).toHaveURL(/\/servers\//u);
});

test("keeps every form's edits until they are saved or discarded, across a change of shell", async ({
  page,
}) => {
  await page.goto("/node/system");
  const main = page.getByRole("main");
  const pill = page.getByRole("region", { name: "Unsaved changes" });
  // A select and a slider change without an input event.
  await main.getByLabel("Log level").click();
  await page.getByRole("option", { name: /debug/iu }).click();
  const starts = main.getByRole("slider", { name: "Starts at once" });
  await starts.press("ArrowRight");
  await expect(pill.getByRole("button", { name: /^Show/u })).toHaveCount(2);
  const { width, height } = page.viewportSize() ?? { width: 1280, height: 800 };
  await page.setViewportSize({ width: 390, height });
  await expect(page.locator("html")).toHaveAttribute("data-shell", "phone");
  await page.setViewportSize({ width, height });
  await expect(rail(page)).toBeVisible();
  await page.keyboard.press("Escape");
  const asks = page.getByRole("alertdialog");
  await asks.getByRole("button", { name: "Keep editing" }).click();
  await rail(page).getByRole("link", { name: "Logs", exact: true }).click();
  await asks.getByRole("button", { name: "Keep editing" }).click();
  await expect(page).toHaveURL(/\/node\/system$/u);
  await expect(main.getByLabel("Log level")).toContainText(/debug/iu);
  await pill.getByRole("button", { name: "Discard" }).click();
  await expect(pill).toHaveCount(0);
  await expect(main.getByLabel("Log level")).toContainText(/info/iu);
});

test("saves two forms that share a revision, and holds a leave until both land @mobile", async ({
  page,
  node,
}) => {
  const read = async () =>
    (
      await node.call<{ organisation: { name: string; recipePolicy: { recipesOnly: boolean } } }>(
        "GET",
        `/v1/orgs/${node.org}`,
      )
    ).organisation;
  const { name } = await read();
  await page.goto(`${node.orgPath}/settings`);
  const main = page.getByRole("main");
  const field = main.getByLabel("Name", { exact: true });
  const only = main.getByRole("switch", { name: "Only run recipes" });
  try {
    await field.fill(`${name} two`);
    await only.click();
    const sent = Promise.withResolvers<void>();
    await page.route("**/recipe-policy", async (route) => {
      await sent.promise;
      await route.continue();
    });
    await page.getByRole("button", { name: "Save", exact: true }).click();
    // Neither can change once Save is pressed: what lands is what was there.
    await expect(page.locator("form[inert]")).toHaveCount(1);
    await expect(page.locator("form[inert]")).toContainText("Only run recipes");
    await page
      .getByRole("button", { name: "Leave Settings" })
      .or(page.getByRole("link", { name: /^Back to/u }))
      .click();
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    await expect(page).toHaveURL(/\/o\/[^/]+\/settings$/u);
    sent.resolve();
    await expect(page).not.toHaveURL(/\/o\/[^/]+\/settings$/u);
    await page.unroute("**/recipe-policy");
    await page.goto(`${node.orgPath}/settings`);
    await expect(field).toHaveValue(`${name} two`);
    expect(await read()).toMatchObject({
      name: `${name} two`,
      recipePolicy: { recipesOnly: true },
    });
  } finally {
    if ((await read()).recipePolicy.recipesOnly) await only.click();
    await field.fill(name);
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.locator("[data-unsaved-pill]")).toHaveCount(0);
  }
  expect(await read()).toMatchObject({ name, recipePolicy: { recipesOnly: false } });
});

test("leaves no page of Settings beneath a deep link it was opened from", async ({ page }) => {
  await page.goto("about:blank");
  await page.goto("/account");
  await page.getByRole("main").getByRole("button", { name: "Connect agent", exact: true }).click();
  await expect(page).toHaveURL(/\/account\/connect$/u);
  const code = page.getByRole("main").getByRole("textbox").first();
  await expect(code).toBeVisible();
  await code.press("Escape");
  await page.keyboard.press("Escape");
  await expect(rail(page)).toBeHidden();
  await expect(page.getByRole("heading", { level: 1 })).not.toHaveText("Account & tokens");
  await page.goBack();
  await expect(page).toHaveURL("about:blank");
});

test("slides Settings away on Ctrl+B and brings the app's sidebar back as it was", async ({
  page,
  node,
}) => {
  await page.goto(node.paperPath);
  await expect(entry(page)).toBeVisible();
  await page.keyboard.press("Control+b");
  const content = page.locator('[data-slot="sidebar-inset"]');
  await expect.poll(async () => (await content.boundingBox())?.x).toBe(64);
  await entry(page).click();
  await expect.poll(async () => (await content.boundingBox())?.x).toBe(256);
  await page.keyboard.press("Control+b");
  await expect.poll(async () => (await content.boundingBox())?.x).toBe(8);
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(/\/servers\//u);
  await expect.poll(async () => (await content.boundingBox())?.x).toBe(64);
});

test("names a project's health while its shortcuts cover the count", async ({ page, node }) => {
  await page.goto(node.orgPath);
  const link = page.locator("[data-sidebar-project] a").first();
  await expect(link).toHaveAccessibleName(/, \d+ of \d+ running/u);
  await link.focus();
  await expect(page.locator("[data-project-count]").first()).toBeHidden();
  await expect(link).toHaveAccessibleName(/, \d+ of \d+ running/u);
});
