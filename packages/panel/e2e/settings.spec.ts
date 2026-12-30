/** Desktop Settings: it takes over the sidebar's slot, and leaves for wherever it was opened from. */
import { expect, type Page } from "@playwright/test";

import { test } from "./harness.ts";
import { ADMIN } from "./nodes.ts";
import { waitUntilSettled } from "./visualHelpers.ts";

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

test("changes the sidebar and the page beside it at once, both complete", async ({
  page,
  node,
}) => {
  await page.goto(node.paperPath);
  await waitUntilSettled(page);
  await page.route("**/api/**", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 300));
    await route.continue().catch(() => {});
  });
  const seen = page.evaluate(
    () =>
      new Promise<ReadonlyArray<string>>((resolve) => {
        const looks: Array<string> = [];
        const shown = (what: string) =>
          document.querySelector(what)?.checkVisibility({ visibilityProperty: true }) === true;
        const look = () => {
          const now = [
            shown('[data-sidebar-panel="settings"]') ? "settings" : "app",
            shown('[data-sidebar-panel="settings"] li') ? "listed" : "",
            document.querySelector("main h1")?.textContent === "General" ? "General" : "",
            shown('main [data-slot="spinner"]') ? "spinner" : "",
          ].join(" ");
          if (now !== looks.at(-1)) looks.push(now);
          const settled = document.querySelector("[aria-busy], [data-arriving]") === null;
          if (now.startsWith("settings") && settled) resolve(looks);
          else requestAnimationFrame(look);
        };
        look();
      }),
  );
  await entry(page).click();
  const looks = await seen;
  expect(looks.map((look) => look.trim())).toEqual(["app", "settings listed General"]);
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

test("gives Escape to a popover or a tooltip over Settings before Settings @firefox", async ({
  page,
  node,
}) => {
  await page.goto(`${node.orgPath}/budget`);
  await expect(rail(page)).toBeVisible();
  const opened = page.locator('[style*="--transform-origin"] > [data-open]');
  await page.getByRole("button", { name: "View CPU allocations" }).click();
  await expect(opened).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(opened).toHaveCount(0);
  await expect(page).toHaveURL(/\/budget$/u);
  await expect(rail(page)).toBeVisible();
  await page
    .getByRole("button", { name: /^Release port/u })
    .first()
    .hover();
  await expect(opened).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(opened).toHaveCount(0);
  await expect(page).toHaveURL(/\/budget$/u);
  await expect(rail(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(rail(page)).toBeHidden();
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
        `/api/orgs/${node.org}`,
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

/**
 * Draws a menu as KeePassXC-Browser does, a manual popover in a closed shadow root added to
 * `<body>`, whose entry fills the focused field. Returns where the entry is.
 */
const showManagerMenu = (page: Page, secret: string) =>
  page.evaluate((value) => {
    const field = document.activeElement;
    if (!(field instanceof HTMLInputElement)) throw new Error("No field has focus.");
    const { left, bottom, width } = field.getBoundingClientRect();
    const wrapper = document.createElement("div");
    const menu = document.createElement("div");
    menu.popover = "manual";
    menu.style.cssText = `position:fixed;inset:auto;margin:0;left:${left}px;top:${bottom}px;width:${width}px`;
    const item = document.createElement("button");
    item.textContent = "admin";
    item.addEventListener("click", () => {
      field.value = value;
      field.dispatchEvent(new Event("input", { bubbles: true }));
      wrapper.remove();
    });
    menu.append(item);
    wrapper.attachShadow({ mode: "closed" }).append(menu);
    document.body.append(wrapper);
    menu.showPopover();
    const box = item.getBoundingClientRect();
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  }, secret);

test("lets a password manager's menu above a dialog fill the password", async ({ page }) => {
  await page.goto("/node/system");
  await page.getByRole("main").getByRole("button", { name: "Save key", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Save the master key" });
  const password = dialog.getByLabel("Your password");
  await expect(password).toBeFocused();
  const item = await showManagerMenu(page, ADMIN.password);
  await page.mouse.move(item.x, item.y);
  await page.mouse.click(item.x, item.y);
  await expect(password).toHaveValue(ADMIN.password);
  await dialog.getByRole("button", { name: "Show key" }).click();
  await expect(dialog.getByText("master.key", { exact: true })).toBeVisible();
});
