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

test("keeps a dialog opened from the sidebar, and its draft, when the shell changes", async ({
  page,
  node,
}) => {
  await page.goto(node.orgPath);
  await page
    .locator('[data-slot="sidebar"]')
    .getByRole("button", { name: "New project", exact: true })
    .click();
  const name = page.getByRole("dialog", { name: "New project" }).getByLabel("Name");
  await name.fill("kept-draft");
  await page.setViewportSize({ width: 600, height: 900 });
  await name.blur();
  await expect(shell(page)).toHaveAttribute("data-shell", "phone");
  await expect(name).toHaveValue("kept-draft");
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(shell(page)).toHaveAttribute("data-shell", "desktop");
  await expect(name).toHaveValue("kept-draft");
});

test("goes on from /settings to the first page on the desktop, and lists them all on a phone @mobile", async ({
  page,
  node,
}) => {
  await page.goto(node.orgPath);
  await expect(page.getByRole("heading", { name: "Fake Games" })).toBeVisible();
  if (test.info().project.name === "desktop") {
    await page.goto("/settings/");
    await expect(page.getByRole("heading", { name: "General", level: 1 })).toBeVisible();
    await expect(page).toHaveURL(/\/o\/[^/]+\/settings$/u);
    // It took that place, so Back does not come back to it.
    await page.goBack();
    await expect(page.getByRole("heading", { name: "Fake Games" })).toBeVisible();
    return;
  }
  await page.goto("/settings");
  const main = page.getByRole("main");
  await expect(main.getByRole("region")).toHaveCount(3);
  await main.getByRole("link", { name: /^Members/u }).click();
  await expect(page.getByRole("heading", { name: "Members", level: 1 })).toBeVisible();
  await page.getByRole("link", { name: "Back to Settings" }).click();
  await expect(page.getByRole("heading", { name: "Settings", level: 1 })).toBeVisible();
  // Back to the list, not another one on top.
  await expect.poll(() => page.evaluate(() => history.state.idx)).toBe(0);
});

test("sends /settings to an organisation the person is still in, not the one visited last", async ({
  page,
  node,
  refusals,
}) => {
  const left = "org_01m83gn9e8ef7bz15dxksj99sv";
  // The shell starts from the one visited last, and drops it once the list answers.
  for (const path of [`/v1/orgs/${left}`, `/v1/orgs/${left}/projects`])
    refusals.push({ method: "GET", path, status: 404 });
  await page.goto(node.orgPath);
  await expect(page.getByRole("heading", { name: "Fake Games" })).toBeVisible();
  await page.evaluate((org) => localStorage.setItem("alloco_last_org", org), left);
  await page.goto("/settings");
  await expect(page.getByRole("heading", { name: "General", level: 1 })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Name", exact: true })).toHaveValue("Fake Games");
});

test("keeps the dock on a recipe's outline, and gives its YAML the bottom edge @phone", async ({
  page,
  node,
}) => {
  await page.goto(`/node/recipes/${node.recipe}`);
  const dock = page.getByRole("navigation", { name: "Main", exact: true });
  const yaml = page.getByRole("button", { name: "YAML", exact: true });
  await expect(yaml).toBeVisible();
  await expect(dock).toBeVisible();
  await yaml.click();
  await expect(dock).toBeHidden();
  await page.getByRole("button", { name: "Form", exact: true }).click();
  await expect(dock).toBeVisible();
});

test("goes Back past the hub once a phone's Settings is widened to the desktop", async ({
  page,
  node,
}) => {
  await page.setViewportSize({ width: 600, height: 900 });
  await page.goto(node.orgPath);
  await page
    .getByRole("navigation", { name: "Main", exact: true })
    .getByRole("link", { name: "Settings" })
    .click();
  await page.getByRole("main").getByRole("link", { name: "General" }).click();
  await expect(page.getByRole("heading", { name: "General", level: 1 })).toBeVisible();
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(shell(page)).toHaveAttribute("data-shell", "desktop");
  await page.goBack();
  await expect(page.getByRole("heading", { name: "Fake Games" })).toBeVisible();
  await expect.poll(() => page.evaluate(() => history.state.idx)).toBe(0);
});

test("opens an old ?more address on its section @phone", async ({ page, node }) => {
  await page.goto(`${node.projectPath}/network?more`);
  await expect(page.getByRole("list", { name: "Addresses" })).toBeVisible();
  await expect(
    page
      .getByRole("navigation", { name: "Project sections" })
      .getByRole("link", { name: "Network" }),
  ).toHaveAttribute("aria-current", "page");
});

test("lists in Settings only what a guest may open, and keeps every place in reach @phone", async ({
  browser,
  node,
}) => {
  const username = `guest-${Date.now().toString(36)}`;
  const password = "just-looking-around";
  const person = await node.call<{ id: string }>("POST", "/v1/people", { username, password });
  await node.call("POST", "/v1/memberships", {
    personId: person.id,
    scope: `project:${node.project}`,
    roleId: "rol_00000000000000000000000002",
  });
  const context = await browser.newContext({
    viewport: { width: 320, height: 710 },
    ...touch,
    baseURL: node.url,
    storageState: { cookies: [], origins: [] },
  });
  const page = await context.newPage();
  await page.goto("/settings");
  await page.getByLabel("Username").fill(username);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  const main = page.getByRole("main");
  await expect(main.getByRole("region", { name: `You ${username}` })).toBeVisible();
  await expect(main.getByRole("region", { name: /^Node/u })).toHaveCount(0);
  await expect(main.getByRole("link", { name: /^(?:Members|Roles)/u })).toHaveCount(0);
  await expect(main.getByRole("link", { name: "Account & tokens" })).toBeVisible();
  await expect(main.getByRole("button", { name: "Sign out" })).toBeVisible();
  await expect(
    page.getByRole("navigation", { name: "Main", exact: true }).getByRole("link"),
  ).toHaveText(["Fleet", "Activity", "Recipes", "Settings"]);
  await context.close();
});

test.describe("with motion", () => {
  test.use({ reducedMotion: "no-preference" });

  /** Runs `act` with motion slowed down, then tells how the pane came in: "from the right", … */
  const entrance = async (page: Page, title: string, act: () => Promise<unknown>) => {
    const watched = page.evaluate(
      (name) =>
        new Promise<string>((resolve) => {
          const end = performance.now() + 5_000;
          // The one before is slowed down too.
          for (const part of document.querySelectorAll("[data-screen-header] ~ *"))
            for (const animation of part.getAnimations()) animation.finish();
          const look = () => {
            const pane = document.querySelector("[data-screen-header] ~ *:not(:empty)");
            const shown = document.querySelector("main h1")?.textContent === name;
            const { opacity, translate } = getComputedStyle(pane ?? document.body);
            if (shown && opacity !== "1")
              resolve(
                translate === "none"
                  ? "in place"
                  : `from the ${translate.startsWith("-") ? "left" : "right"}`,
              );
            else if (performance.now() > end) resolve("still");
            else requestAnimationFrame(look);
          };
          requestAnimationFrame(look);
        }),
      title,
    );
    await act();
    return watched;
  };

  test("moves a phone's places by where they sit, and keeps up with quick taps @phone", async ({
    page,
    node,
  }) => {
    const main = page.getByRole("main");
    const heading = (name: string) => page.getByRole("heading", { name, level: 1 });
    const back = (to: string) => page.getByRole("link", { name: `Back to ${to}`, exact: true });
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Animation.enable");
    await page.goto(node.orgPath);
    await expect(heading("Fake Games")).toBeVisible();
    // Slow enough to look at each entrance, and to tap in the middle of one.
    await cdp.send("Animation.setPlaybackRate", { playbackRate: 0.1 });
    const survival = main.getByRole("link", { name: /^survival\b/u });
    expect(await entrance(page, "survival", () => survival.click())).toBe("from the right");
    const volumes = main.getByRole("link", { name: "Volumes" });
    expect(await entrance(page, "survival", () => volumes.click())).toBe("in place");
    expect(await entrance(page, "Fake Games", () => back("Fleet").click())).toBe("from the left");
    const recipes = page.getByRole("navigation", { name: "Main" }).getByRole("link", {
      name: "Recipes",
    });
    expect(await entrance(page, "Recipes", () => recipes.click())).toBe("in place");
    // Opened for the first time, the loaded page takes over from its placeholder midway.
    const { recipe } = await node.call<{ recipe: { name: string } }>(
      "GET",
      `/v1/recipes/${node.recipe}`,
    );
    const row = main.getByRole("link").filter({ hasText: recipe.name }).first();
    expect(await entrance(page, recipe.name, () => row.click())).toBe("from the right");
    const revisions = main.getByRole("link", { name: "Revisions" });
    expect(await entrance(page, recipe.name, () => revisions.click())).toBe("in place");

    await page.goto(`${node.paperPath}/files`);
    const folder = main.getByRole("button", { name: "world", exact: true });
    await expect(folder).toBeVisible();
    await cdp.send("Animation.setPlaybackRate", { playbackRate: 0.1 });
    expect(await entrance(page, "paper", () => folder.click())).toBe("from the right");
    expect(await entrance(page, "paper", () => page.goBack())).toBe("from the left");
    // Mid-slide, the title passes behind the next Back rather than take its tap.
    await back("survival").click();
    await expect(heading("survival")).toBeFocused();
    await back("Fleet").click();
    await expect(heading("Fake Games")).toBeFocused();
  });
});
