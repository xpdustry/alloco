import * as NodeFSP from "node:fs/promises";

import { IdSuffix } from "@alloco/contract";
import { expect, type Locator, type Page, type Route } from "@playwright/test";

import { checkCompactControls, expectCompactTarget } from "./compact.ts";
import {
  boxOf,
  holdRoute,
  isCompactViewport,
  patchJson,
  pathOf,
  setSimulatedKeyboardHeight,
  test,
  type WorkerNode,
} from "./harness.ts";
import { ADMIN } from "./nodes.ts";
import { atRest } from "./visualHelpers.ts";
import type { Schemas } from "./wire.ts";

test.use({ reducedMotion: "reduce" });

/** The organisation's home, where a signed-in admin lands. */
const openHome = async (page: Page) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Fake Games" })).toBeVisible();
};

const openSurvival = async (page: Page) => {
  const main = page.getByRole("main");
  // A phone's row says how the project is doing in the same link.
  await main
    .getByRole(
      "link",
      isCompactViewport(page) ? { name: /^survival\b/u } : { name: "survival", exact: true },
    )
    .click();
  await expect(page.getByRole("heading", { name: "survival" })).toBeVisible();
  await atRest(page.getByRole("main"));
};

/** From the organisation's home to the seeded game server, the way a person clicks there. */
const openPaper = async (page: Page) => {
  await openSurvival(page);
  await page.getByRole("link", { name: /paper/u }).first().click();
  await expect(page.getByRole("heading", { name: "paper" })).toBeVisible();
  await atRest(page.getByRole("main"));
};

/** The seeded file, in the folder's table. */
const properties = (page: Page) =>
  page.getByRole("button", { name: "server.properties", exact: true }).first();

/** One of a server's sections: the same links on both shells, scrolled into reach on a phone. */
const section = (page: Page, name: string) =>
  page
    .getByRole("navigation", { name: "Server sections" })
    .getByRole("link", { name, exact: true });

const tab = (page: Page, name: string) => section(page, name).click();

const signInAt = async (page: Page, path: string, { remember = true } = {}) => {
  // Leave the previous screen before clearing cookies so its pending reads can finish or cancel.
  await page.goto("about:blank");
  await page.context().clearCookies();
  await page.goto(path);
  await page.getByLabel("Username").fill(ADMIN.username);
  await page.getByLabel("Password", { exact: true }).fill(ADMIN.password);
  if (!remember) await page.getByText("Remember me", { exact: true }).click();
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
};

test("signs in for a short while without Remember me, and keeps that choice @mobile", async ({
  page,
}) => {
  await signInAt(page, "/", { remember: false });
  await expect(page.getByRole("navigation").first()).toBeVisible();
  const { sessions } = await (await page.request.get("/api/me/sessions")).json();
  const current = sessions.find((session: { current: boolean }) => session.current);
  expect(Date.parse(current.expiresAt) - Date.parse(current.createdAt)).toBe(12 * 3_600_000);
  const cookies = await page.context().cookies();
  expect(cookies.find(({ name }) => name === "alloco_session")?.expires).toBe(-1);

  await page.goto("about:blank");
  await page.context().clearCookies();
  await page.goto("/");
  await expect(page.getByRole("checkbox", { name: "Remember me" })).not.toBeChecked();
});

test("keeps one dock from Fleet to a server, and steps aside for the command bar @phone", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 710 });
  await openHome(page);
  const main = page.getByRole("main");
  const project = main.getByRole("link", { name: /^survival\b/u });
  await expect(project.getByText("CPU", { exact: true })).toBeVisible({ timeout: 12000 });
  const icon = await boxOf(project.locator("> :first-child"));
  expect(icon.x).toBe(32);

  const dock = page.getByRole("navigation", { name: "Main", exact: true });
  const places = dock.getByRole("link");
  const jump = dock.getByRole("button", { name: "Jump to server" });
  await expect(places).toHaveText(["Fleet", "Activity", "Recipes", "Settings"]);
  await expect(places.first()).toHaveAttribute("aria-current", "page");
  for (const target of [...(await places.all()), jump]) {
    const { width, height } = await boxOf(target);
    expect(Math.min(width, height)).toBeGreaterThanOrEqual(44);
  }
  expect(
    await places.evaluateAll((links) => links.every((el) => el.scrollWidth <= el.clientWidth)),
  ).toBe(true);
  const at = await boxOf(dock);

  await openSurvival(page);
  await expect(places.first()).toHaveAttribute("aria-current", "true");
  expect(await boxOf(dock)).toEqual(at);
  const sections = main.getByRole("navigation", { name: "Project sections" });
  await sections.getByRole("link", { name: "Network" }).click();
  const addresses = main.getByRole("list", { name: "Addresses" });
  await addresses.getByRole("link", { name: "paper", exact: true }).click();
  await expect(page.getByRole("heading", { name: "paper" })).toBeVisible();
  expect(await boxOf(dock)).toEqual(at);
  await tab(page, "Console");
  await expect(page.getByRole("textbox", { name: "Command", exact: true })).toBeVisible();
  await expect(dock).toBeHidden();
  await tab(page, "Overview");
  await expect(dock).toBeVisible();
  // Fleet is beneath, so the dock goes back to it rather than stacking another.
  await places.first().click();
  await expect(page.getByRole("heading", { name: "Fake Games" })).toBeVisible();
  await expect.poll(() => page.evaluate(() => history.state.idx)).toBe(0);
});

test("scrolls to the top when the dock's current place is tapped, and keeps the last row clear of it @phone", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 420 });
  await openHome(page);
  const dock = page.getByRole("navigation", { name: "Main", exact: true });
  await dock.getByRole("link", { name: "Settings" }).click();
  await expect(page.getByRole("heading", { name: "Settings", exact: true })).toBeVisible();
  const out = page.getByRole("button", { name: "Sign out" });
  await expect(out).toBeAttached();
  await scroller(page).evaluate((view) => view.scrollTo(0, view.scrollHeight));
  const last = await boxOf(out);
  expect(last.y + last.height).toBeLessThanOrEqual((await boxOf(dock)).y);
  await dock.getByRole("link", { name: "Settings" }).click();
  await expect.poll(() => scroller(page).evaluate((view) => view.scrollTop)).toBe(0);
  await expect(page).toHaveURL(/\/settings$/u);
});

test("aligns server metrics as the table collapses and switches views without losing filter or sort", async ({
  page,
  node,
}) => {
  await page.goto(node.projectPath);
  const main = page.getByRole("main");
  const table = main.getByRole("table", { name: "Servers" });
  await expect(main.getByRole("button", { name: "Card view" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await main.getByRole("button", { name: "Table view" }).click();
  await expect(table).toBeVisible();
  const paperRow = table
    .getByRole("row")
    .filter({ has: page.getByRole("link", { name: "paper", exact: true }) });
  const traffic = paperRow.getByRole("button", { name: /^Network traffic for paper,/u });
  await expect(traffic).toBeVisible({ timeout: 12_000 });
  await page.evaluate(() => document.fonts.ready);
  for (const width of [900, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const headings = table.getByRole("columnheader");
    const centers = await headings.evaluateAll((cells) =>
      cells
        .filter((cell) => cell.clientWidth > 1)
        .map((cell) => {
          const rect = cell.getBoundingClientRect();
          return rect.top + rect.height / 2;
        }),
    );
    expect(
      Math.max(...centers) - Math.min(...centers),
      `Header alignment at ${width}px`,
    ).toBeLessThanOrEqual(1);
    const labels = headings.getByRole("button", { name: /^(CPU|Memory|Network)$/u });
    const values = paperRow.getByText(/^\d+%$/u).or(traffic);
    const leftEdges = (elements: Element[]) =>
      elements.map((el) => Math.round(el.getBoundingClientRect().left));
    // A heading starts with its words: its hover paint reaches past them.
    const expected = await labels.evaluateAll((buttons) =>
      buttons.map((button) => {
        const words = document.createRange();
        words.selectNodeContents(button);
        return Math.round(words.getBoundingClientRect().left);
      }),
    );
    expect(expected).toHaveLength(3);
    expect(await values.evaluateAll(leftEdges), `Metric columns at ${width}px`).toEqual(expected);
  }

  const cards = main.getByRole("button", { name: "Card view" });
  const filter = main.getByRole("textbox", { name: "Filter by name or status" });
  const sort = main
    .getByRole("group", { name: "Sort servers" })
    .getByRole("button", { name: /^Memory/u });
  await cards.click();
  await expect(cards).toHaveAttribute("aria-pressed", "true");
  await sort.click();
  await page.keyboard.press("/");
  await expect(filter).toBeFocused();
  await filter.fill("PAPER");
  await main.getByRole("button", { name: "Table view" }).click();
  await expect(sort).toHaveAttribute("aria-pressed", "true");
  await expect(table.getByRole("link", { name: "paper", exact: true })).toBeVisible();
  await expect(table.getByRole("link", { name: "map", exact: true })).toHaveCount(0);
  const servers = main.getByRole("region", { name: "Servers" });
  const cardsSlot = servers.locator('[data-slot="card"]');
  const list = servers.getByRole("list");
  for (const width of [820, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const entries = width < 768 ? list : cardsSlot;
    await expect(entries.getByRole("link", { name: "paper", exact: true })).toBeVisible();
    await expect(servers.getByRole("group", { name: "Server view" })).toBeHidden();
    await expect(table).toHaveCount(0);
    await expect(sort).toHaveAttribute("aria-pressed", "true");
    await expect(filter).toHaveValue("PAPER");
  }
  await filter.fill("no-matching-server");
  await expect(main.getByText(/No servers match/u)).toBeVisible();
  await main.locator("[data-quick-filter]").getByRole("button", { name: "Clear filter" }).click();
  await expect(filter).toBeFocused();
  await expect(list.getByRole("link", { name: "map", exact: true })).toBeVisible();
  await page.reload();
  await expect(list.getByRole("link", { name: "paper", exact: true })).toBeVisible();
  await expect(table).toHaveCount(0);
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(table).toBeVisible();
  await expect(main.getByRole("button", { name: "Table view" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(cardsSlot).toHaveCount(0);
  await filter.fill("paper");
  await filter.press("Enter");
  await expect(main.getByRole("heading", { name: "paper", level: 1 })).toBeVisible();
});

test(
  "skips to content, focuses each new page's heading, and titles the tab after it",
  { tag: "@mobile" },
  async ({ page }) => {
    await openHome(page);
    await expect(page).toHaveTitle("Fleet - Alloco");
    // A fresh load leaves focus alone, so the first Tab reaches the skip link before anything else.
    await page.reload();
    await expect(page.getByRole("heading", { name: "Fake Games" })).toBeVisible();
    await page.keyboard.press("Tab");
    const skip = page.getByRole("link", { name: "Skip to content" });
    await expect(skip).toBeFocused();
    await expect(skip).toBeInViewport();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("main")).toBeFocused();

    await openPaper(page);
    await expect(page.getByRole("heading", { level: 1, name: "paper" })).toBeFocused();
    await expect(page).toHaveTitle("paper - Alloco");
    // Switching tabs keeps the same screen: focus stays on the tab, the title on the server.
    await tab(page, "Console");
    await expect(page).toHaveURL(/\/console$/u);
    await expect(section(page, "Console")).toBeFocused();
    await expect(page).toHaveTitle("paper - Alloco");
  },
);

test("saves a server's mount directly and restarts it to apply", async ({ page, node }) => {
  await page.goto(`${node.paperPath}/volumes`);
  const needed = page.getByRole("button", { name: "Restart needed Review", exact: true });
  const readOnly = page
    .getByRole("list", { name: "Volumes" })
    .getByText("Read-only")
    .filter({ visible: true });
  const flip = async (item: string, save: string) => {
    await page.getByRole("button", { name: "Actions for world", exact: true }).click();
    await page.getByRole("menuitem", { name: item }).click();
    const dialog = page.getByRole("dialog", { name: /^Make world/u });
    await dialog.getByRole("button", { name: save, exact: true }).click();
    await expect(dialog).toBeHidden();
  };
  // Saved, not applied: paper keeps its running container until it restarts.
  await flip("Make read-only…", "Save");
  await expect(readOnly).toBeVisible();
  await expect(needed).toBeVisible();
  await needed.click();
  const review = page.getByRole("alertdialog", { name: "Restart paper?" });
  await expect(review.getByRole("listitem")).toHaveText("Volume mounts");
  await review.getByRole("button", { name: "Cancel" }).click();
  await expect(needed).toBeFocused();
  // The toolbar must not bypass review while saved changes are pending.
  await page.getByRole("button", { name: "Restart", exact: true }).click();
  await expect(review.getByRole("listitem")).toHaveText("Volume mounts");
  await review.getByRole("button", { name: "Restart server" }).click();
  await expect(needed).toBeHidden({ timeout: 20_000 });
  // Save & restart puts it back in one go, leaving nothing to restart.
  await flip("Make writable…", "Save & restart");
  await expect(readOnly).toBeHidden();
  await expect(needed).toBeHidden({ timeout: 20_000 });
});

test("includes a volume's managed files in its backups only once confirmed @phone", async ({
  page,
  node,
  refusals,
}) => {
  await page.goto(`${node.paperPath}/volumes`);
  const badge = page
    .getByRole("list", { name: "Volumes" })
    .getByText("Managed files in backups", { exact: true });
  const setting = async () => {
    await page.getByRole("button", { name: "Actions for world", exact: true }).click();
    await page.getByRole("menuitem", { name: /^Include managed files in backups/u }).click();
  };
  const confirm = page.getByRole("alertdialog", { name: "Include managed files in backups?" });
  // Narrow rows tuck the note behind their details: open them so hidden means off.
  const reveal = async () => {
    await expect(
      page.getByRole("button", { name: "Actions for world", exact: true }),
    ).toBeVisible();
    const details = page.getByRole("button", { name: "Details for world", exact: true });
    if ((await details.getAttribute("aria-expanded")) !== "true") await details.click();
    await expect(details).toHaveAttribute("aria-expanded", "true");
    await expect(page.getByRole("combobox", { name: "Backup policy for world" })).toBeVisible();
  };
  await reveal();
  await expect(badge).toBeHidden();
  await setting();
  await expect(confirm).toContainText("Anyone who can download");
  await confirm.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(badge).toBeHidden();
  await setting();
  await confirm.getByRole("button", { name: "Include managed files", exact: true }).click();
  await expect(badge).toBeVisible();
  const marked = page.getByRole("button", { name: /With managed files/u });
  const listed = page
    .getByText("No backups yet")
    .or(page.getByRole("button", { name: /^Backup actions for /u }).first());
  await tab(page, "Backups");
  await expect(listed).toBeVisible();
  const before = await marked.count();
  await page.getByRole("button", { name: "Back up now", exact: true }).click();
  await expect(marked).toHaveCount(before + 1, { timeout: 20_000 });
  // Turning it off asks nothing and leaves the backups it took marked.
  await tab(page, "Volumes");
  await reveal();
  await page.route(
    "**/api/volumes/*/backup-policy",
    async (route) => {
      refusals.push({ method: "PUT", path: pathOf(route.request().url()), status: 409 });
      await route.fulfill({
        status: 409,
        json: {
          type: "https://alloco.dev/problems/conflict",
          status: 409,
          title: "Request conflicts with the current state",
          code: "stale_revision",
          detail: "The backup settings changed.",
        },
      });
    },
    { times: 1 },
  );
  await setting();
  await expect(
    page
      .getByRole("region", { name: "Notifications" })
      .getByText(/This resource changed since you loaded it\./u)
      .first(),
  ).toBeVisible();
  await expect(badge).toBeVisible();
  await setting();
  await expect(confirm).toBeHidden();
  await expect(badge).toBeHidden();
  await tab(page, "Backups");
  await expect(marked).toHaveCount(before + 1);
});

test(
  "stops and starts a server and sees its live state change",
  { tag: "@mobile" },
  async ({ page, node }) => {
    await page.goto(node.paperPath);
    const state = page
      .getByRole("main")
      .getByText(/^(Running|Stopped|Starting|Stopping)$/u)
      .first();
    await expect(state).toHaveText("Running");
    const power = page.getByRole("button", { name: "Power actions, paper", exact: true });
    if (isCompactViewport(page)) await power.click();
    await page.getByRole("button", { name: "Stop", exact: true }).click();
    if (isCompactViewport(page))
      await page.getByRole("button", { name: "Stop server", exact: true }).click();
    await expect(state).toHaveText("Stopped", { timeout: 20_000 });
    await expect(page.getByRole("log", { name: "Console output" })).toHaveCount(0);
    if (isCompactViewport(page)) await power.click();
    await page.getByRole("button", { name: "Start", exact: true }).click();
    await expect(state).toHaveText("Running", { timeout: 20_000 });
    if (isCompactViewport(page)) await tab(page, "Console");
    await expect(page.getByRole("log", { name: "Console output" })).toBeVisible();
  },
);

test("keeps Fleet creation controls aligned @phone", async ({ page }) => {
  await openHome(page);
  const main = page.getByRole("main");
  const project = main.getByRole("button", { name: "New project", exact: true });
  const server = main.getByRole("button", { name: "New server", exact: true });
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await atRest(page.getByRole("main"));
    // touch.spec checks their 44px hit areas.
    const [one, other] = [await boxOf(project), await boxOf(server)];
    expect([one.y, one.height]).toEqual([other.y, other.height]);
  }
});

test("keeps the active Overview height steady as readings arrive", async ({ page, node }) => {
  const release = await holdRoute(page, "**/api/units/*/metrics");
  const usage = page.getByRole("region", { name: "Usage" });
  const height = () => usage.evaluate((element) => element.getBoundingClientRect().height);
  try {
    await page.goto(node.paperPath);
    await expect(usage).toBeVisible();
    const before = await height();
    release();
    await expect(usage.getByRole("img", { name: /CPU usage/u })).toBeVisible({ timeout: 15000 });
    // Historical points can arrive before the first live sample.
    await expect(usage.getByRole("status")).toHaveCount(0, { timeout: 15_000 });
    expect(await height()).toBe(before);
  } finally {
    release();
    await page.unrouteAll({ behavior: "wait" });
  }
});

test(
  "changes the overview time range, inspects network traffic, and keeps shortcuts level",
  { tag: "@mobile" },
  async ({ page, node }) => {
    await page.goto(node.paperPath);
    const usage = page.getByRole("region", { name: "Usage" });
    await expect(usage).toBeVisible();
    const range = page.getByRole("combobox", { name: "Time range" });
    if (await range.isVisible()) {
      if (isCompactViewport(page)) {
        await expectCompactTarget(range);
        const box = await range.boundingBox();
        if (box === null) throw new Error("Missing range control");
        await page.touchscreen.tap(box.x + box.width / 2, box.y - 4);
      } else await range.click();
      await page.getByRole("option", { name: "24h" }).click();
      await expect(range).toHaveText("24h");
    } else {
      const day = page.getByRole("button", { name: "24h" });
      await day.click();
      await expect(day).toHaveAttribute("aria-pressed", "true");
    }
    await expect(usage.getByRole("img", { name: "CPU usage over the last day" })).toBeVisible({
      timeout: 15_000,
    });
    await usage.getByRole("button", { name: /Network breakdown/u }).click();
    const info = page.getByRole("dialog", { name: "Network breakdown" });
    await expect(info.getByText("In", { exact: true })).toBeVisible();
    await expect(info.getByText("Out", { exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(info).toBeHidden();

    await page.setViewportSize({ width: 390, height: 844 });
    const links = page.getByRole("navigation", { name: "Quick sections" }).getByRole("link");
    await expect(links).toHaveCount(3);
    await expect(links.filter({ hasText: "Activity" }).locator("time")).toBeVisible();
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      await atRest(page.getByRole("main"));
      expect(
        await links.evaluateAll((rows) => rows.map((row) => row.getBoundingClientRect().height)),
      ).toEqual([52, 52, 52]);
    }
  },
);

const withSavedRun = async (page: Page) => {
  const id = "run_01j0qp00000000000000000000";
  const at = "2026-10-12T10:15:10Z";
  await patchJson<Schemas["UnitRunList"]>(page, "**/api/units/*/runs?*", (data) => {
    data.runs.push({
      id,
      startedAt: "2026-10-12T10:11:10Z",
      exitedAt: at,
      cause: "oom",
      exitCode: 137,
      hasLogs: true,
    });
  });
  await page.route(`**/api/units/*/runs/${id}/logs`, async (route) => {
    const logs: Schemas["RunLogs"] = {
      lines: [{ seq: 1, stream: "stderr", at, text: "Out of \u001b[31mmemory\u001b[0m" }],
      available: true,
      truncated: false,
    };
    await route.fulfill({ json: logs });
  });
  return id;
};

test("sends console commands, finds live output, and visits a saved run without sending the draft @mobile", async ({
  page,
  node,
}) => {
  const id = await withSavedRun(page);
  await page.goto(`${node.paperPath}/console`);
  const command = page.getByRole("textbox", { name: "Command", exact: true });
  await expect(command).toBeEnabled({ timeout: 20_000 });
  await expect(page.getByRole("main").getByText("Live", { exact: true })).toHaveCount(0);
  if (isCompactViewport(page)) {
    await expect(page.getByRole("button", { name: "Power actions, paper" })).toBeVisible();
    // The command bar has the bottom edge, so the dock makes way.
    await expect(page.locator("[data-phone-dock]")).toBeHidden();
  }
  const word = `pear-${Date.now()}`;
  const sent = `say ${word} ${word}`;
  await expect(command).toHaveAttribute("placeholder", "Type a command");
  await command.fill(sent);
  await command.press("Enter");
  await expect(command).toHaveValue("");
  const live = page.getByRole("log", { name: "Console output" });
  await expect(live).toContainText(sent);
  await command.fill("say /later");
  const trigger = page.getByRole("button", { name: "Find in logs" });
  await command.press("ControlOrMeta+f");
  const find = page.getByRole("textbox", { name: "Find in logs" });
  await find.fill(word.toUpperCase());
  await expect(live.locator("mark")).toHaveCount(2);
  for (const name of ["Previous match", "Next match"]) {
    const match = page.getByRole("button", { name, exact: true });
    await expect(match).toBeEnabled();
    await expectCompactTarget(match);
  }
  await expect(live.locator("mark").last()).toHaveAttribute("aria-current", "true");
  await find.press("Shift+Enter");
  await expect(live.locator("mark").first()).toHaveAttribute("aria-current", "true");
  await find.press("Escape");
  await expect(trigger).toBeFocused();
  await page.getByRole("button", { name: "Past runs" }).click();
  await page
    .getByRole("menuitem", { name: /Ran out of memory/u })
    .last()
    .click();
  await expect(page).toHaveURL(new RegExp(`[?]run=${id}$`, "u"));
  await expect(command).toBeHidden();
  const saved = page.getByRole("log", { name: "Run output" });
  await expect(saved).toContainText("Out of memory");
  await trigger.click();
  await find.fill("of memory");
  await expect(saved.locator("mark[data-active]")).toHaveCount(2);
  await expect(saved.locator("mark[aria-current]")).toHaveCount(1);
  await page.getByRole("button", { name: "Close search" }).click();
  await page.getByRole("button", { name: "Live", exact: true }).click();
  await expect(page).toHaveURL(/\/console$/u);
  await expect(command).toHaveValue("say /later");
  await expect(live).not.toContainText("/later");

  // Activity opens the same logs in a sheet. The first Escape belongs to Find.
  await tab(page, "Activity");
  await page.getByRole("button", { name: "Runs", exact: true }).click();
  await page
    .getByRole("list", { name: "Run history" })
    .getByRole("listitem")
    .filter({ hasText: "Ran out of memory" })
    .last()
    .getByRole("button", { name: "Logs" })
    .click();
  await expect(saved).toContainText("Out of memory");
  await trigger.click();
  await find.fill("memory");
  await find.press("Escape");
  await expect(trigger).toBeFocused();
  await expect(saved).toBeVisible();
  await trigger.press("Escape");
  await expect(saved).toBeHidden();
});

test("shows who used a console, and narrows Activity to one person @mobile", async ({
  page,
  node,
}) => {
  await node.call("POST", `/api/units/${node.paper}/console/commands`, { command: "list" });
  await page.goto(`${node.paperPath}/history`);
  const sent = page.getByRole("link", { name: "Sent console commands", exact: true }).first();
  await expect(sent).toBeVisible();
  await page.getByRole("button", { name: "Filters", exact: true }).click();
  const person = page.getByRole("combobox", { name: "Person", exact: true });
  await person.click();
  const narrowed = page.waitForRequest(/\/api\/history\?.*person=per_/u);
  await page.getByRole("option", { name: ADMIN.username, exact: true }).click();
  await narrowed;
  await expect(page.getByRole("button", { name: "Filters (1)" })).toBeVisible();
  await expect(sent).toBeVisible();
  await sent.click();
  await expect(page).toHaveURL(/\/console$/u);
});

const searchSheet = async (page: Page) => {
  const sheet = page.getByRole("dialog", { name: "Search" });
  await expect(sheet).toHaveAttribute("data-slot", "sheet-content");
  await expect(sheet).toHaveAttribute("data-side", "bottom");
  // Wait for the opening slide before measuring the input or filtering.
  await expect
    .poll(() =>
      sheet.evaluate((el) => {
        const { left, right, bottom } = el.getBoundingClientRect();
        return [Math.round(left), Math.round(right - innerWidth), Math.round(bottom - innerHeight)];
      }),
    )
    .toEqual([0, 0, 0]);
  const input = sheet.getByPlaceholder("Search all organisations…");
  await expect(input).toBeFocused();
  return { sheet, input };
};

test("keeps Activity selected through Jump and searches all organisations in a phone sheet @phone", async ({
  page,
}) => {
  await openHome(page);
  const dock = page.getByRole("navigation", { name: "Main", exact: true });
  const activity = dock.getByRole("link", { name: "Activity" });
  const jump = dock.getByRole("button", { name: "Jump to server" });
  await activity.click();
  await expect(activity).toHaveAttribute("aria-current", "page");
  await jump.click();
  const jumpSheet = page.getByRole("dialog", { name: "Jump to server" });
  await expect(jumpSheet).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(jumpSheet).toBeHidden();
  await expect(jump).toBeFocused();
  await expect(activity).toHaveAttribute("aria-current", "page");
  await dock.getByRole("link", { name: "Fleet" }).click();
  await expect(page.getByRole("heading", { name: "Fake Games" })).toBeVisible();

  const all = async () => {
    await jump.click();
    await jumpSheet.getByRole("button", { name: "Search all organisations" }).click();
    return searchSheet(page);
  };
  const { sheet, input } = await all();
  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();
  await expect(jump).toBeFocused();

  await all();
  const top = await input.evaluate((el) => el.getBoundingClientRect().top);
  await input.pressSequentially("paper");
  const paper = sheet.getByRole("option", { name: /paper/u }).first();
  await expect(paper).toBeVisible();
  await expect(input).toBeFocused();
  await expect(input).toHaveValue("paper");
  expect(await input.evaluate((el) => el.getBoundingClientRect().top)).toBeCloseTo(top, 0);
  // A keyboard that shrinks only the visual viewport must not cover the sheet or its field.
  await setSimulatedKeyboardHeight(page, 510);
  await expect
    .poll(() => sheet.evaluate((el) => el.getBoundingClientRect().bottom))
    .toBeLessThanOrEqual(511);
  expect(await input.evaluate((el) => el.getBoundingClientRect().bottom)).toBeLessThanOrEqual(510);
  await expect(input).toBeFocused();
  await setSimulatedKeyboardHeight(page, null);
  await paper.click();
  await expect(page.getByRole("heading", { name: "paper", level: 1 })).toBeVisible();
  await expect(sheet).toBeHidden();
});

test("opens Search directly, as a sheet on a phone and a dialog on desktop @mobile", async ({
  page,
}) => {
  await openHome(page);
  const phone = isCompactViewport(page);
  const trigger = phone
    ? page.getByRole("button", { name: "Jump to server" })
    : page.locator("header").getByRole("button", { name: /^Search/u });
  await trigger.click();
  if (phone) await page.getByRole("button", { name: "Search all organisations" }).click();
  const sheet = page.getByRole("dialog", { name: "Search" });
  if (phone) await searchSheet(page);
  else {
    await expect(sheet).toBeVisible();
    await expect(sheet).not.toHaveAttribute("data-slot", "sheet-content");
    await expect(sheet.getByPlaceholder("Search all organisations…")).toBeFocused();
  }
  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();
  await expect(trigger).toBeFocused();
});

test("shows logs without an input for a service", { tag: "@mobile" }, async ({ page, node }) => {
  await page.goto(node.mapPath);
  await tab(page, "Logs");
  await expect(page.getByRole("log")).toBeVisible();
  if (isCompactViewport(page)) {
    // Nothing to type here, so the dock stays, clear of the log's last line.
    const dock = page.getByRole("navigation", { name: "Main", exact: true });
    await expect(dock).toBeInViewport({ ratio: 1 });
    const log = await boxOf(page.getByRole("log"));
    expect(log.y + log.height).toBeLessThanOrEqual((await boxOf(dock)).y);
    await page.getByRole("button", { name: "Log options" }).click();
    await expect(page.getByText("Wrap long lines", { exact: true })).toHaveAttribute(
      "aria-checked",
      "false",
    );
  } else {
    await expect(page.getByRole("button", { name: "Wrap long lines" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
  }
  await expect(page.getByRole("textbox", { name: "Command", exact: true })).toHaveCount(0);
});

test("discloses project actions for pointer, keyboard and touch @mobile", async ({ page }) => {
  await openHome(page);
  const mobile = isCompactViewport(page);
  const row = mobile
    ? page.getByRole("main").getByRole("listitem").filter({ hasText: "survival" }).first()
    : page.locator("[data-sidebar-project]").filter({ hasText: "survival" }).first();
  const link = row.getByRole("link");
  const edit = row.getByRole("button", { name: "Customize survival" });
  if (mobile) {
    await row.getByRole("button", { name: "Actions for survival" }).click();
    await page.getByRole("menuitem", { name: "Customize…" }).click();
  } else {
    const shortcuts = row.locator("[data-project-shortcuts]");
    await expect(shortcuts).toHaveCSS("opacity", "0");
    await link.hover();
    await expect(shortcuts).toHaveCSS("opacity", "1");
    await link.evaluate(async (el) =>
      Promise.all(el.getAnimations().map((animation) => animation.finished)).then(() => undefined),
    );
    const highlight = await link.evaluate((el) => getComputedStyle(el).backgroundColor);
    await edit.hover();
    await expect(link).toHaveCSS("background-color", highlight);
    await page.mouse.move(0, 0);
    await expect(shortcuts).toHaveCSS("opacity", "0");
    await link.focus();
    await page.keyboard.press("Tab");
    await expect(row.getByRole("button", { name: "Pin survival to sidebar" })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(edit).toBeFocused();
    await page.keyboard.press("Enter");
  }
  const dialog = page.getByRole("dialog", { name: "Customize survival" });
  await expect(dialog.getByRole("textbox", { name: "Name", exact: true })).toHaveValue("survival");
  await expect(dialog.getByRole("radiogroup", { name: "Icon" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  if (!mobile) await expect(edit).toBeFocused();
});

test("deletes an empty project and leaves its screen, but not one with servers @mobile", async ({
  page,
  node,
  refusals,
}, { project: { name: device } }) => {
  const deleting = async (path: string, name: string) => {
    await page.goto(path);
    await page
      .getByRole("main")
      .getByRole("button", { name: `Actions for ${name}` })
      .click();
    await page.getByRole("menuitem", { name: "Delete…" }).click();
    const dialog = page.getByRole("alertdialog", { name: `Delete ${name}?` });
    await dialog.getByRole("button", { name: `Delete ${name}` }).click();
    return dialog;
  };
  refusals.push({ method: "DELETE", path: `/api/projects/${node.project}`, status: 409 });
  const refused = await deleting(node.projectPath, "survival");
  await expect(refused.getByText(/This project still has \d+ servers/u)).toBeVisible();
  await refused.getByRole("button", { name: "Cancel" }).click();
  await expect(page).toHaveURL(/\/projects\//u);

  const name = `leftover-${device}`;
  const { id } = await node.call<{ id: string }>("POST", `/api/orgs/${node.org}/projects`, {
    name,
  });
  // The event can come before the panel has left the screen, which then reads the project again.
  const read = new RegExp(`^/api/projects/${id}(?:/|$)`, "u");
  refusals.push({ method: "GET", path: read, status: 404 });
  await deleting(`${node.orgPath}/projects/${id}/variables`, name);
  await expect(page.getByText(`${name} deleted`)).toBeVisible();
  await expect(page).not.toHaveURL(/\/projects\//u);
  await expect(page.getByRole("heading", { name: "Fake Games" })).toBeVisible();
  await expect(page.getByRole("link", { name })).toHaveCount(0);
});

test(
  "explains file modes, keeps sort across discarded edits, and saves edits across reload",
  { tag: "@mobile" },
  async ({ page, node }) => {
    await page.goto(`${node.paperPath}/files`);
    const toggle = page.getByRole("button", { name: "Show permissions" });
    await expectCompactTarget(toggle);
    await toggle.click();
    const mode = page.getByRole("button", {
      name: "Permissions for server.properties, Others can read",
    });
    if (isCompactViewport(page)) {
      const clearance = await mode.evaluate((button) => {
        const file = button.closest("tr")?.querySelector("button");
        if (!file) throw new Error("Missing file name");
        return (
          button.getBoundingClientRect().top +
          Number.parseFloat(getComputedStyle(button, "::after").top) -
          file.getBoundingClientRect().bottom
        );
      });
      expect(clearance).toBeGreaterThanOrEqual(0);
    }
    await mode.click();
    const details = page.locator('[data-slot="popover-content"]');
    await expect(details).toContainText("0644");
    await expect(details).toContainText("rw-r--r--");
    await page.keyboard.press("Escape");
    await expect(mode).toBeFocused();
    await toggle.click();
    await expect(mode).toHaveCount(0);

    const table = page.getByRole("table");
    // A phone's rows have no columns, so one control sorts them.
    const phone = isCompactViewport(page);
    if (phone) {
      await page.getByRole("button", { name: /^Sort:/u }).click();
      await page.getByRole("menuitemcheckbox", { name: "Smallest first" }).click();
    } else {
      await table.getByRole("button", { name: "Size" }).click();
    }
    await table.getByRole("button", { name: "server.properties", exact: true }).click();
    const editor = page.getByRole("textbox", { name: "Contents of /data/server.properties" });
    await editor.focus();
    await page.keyboard.press("ControlOrMeta+End");
    await page.keyboard.insertText("\ndiscarded=yes");
    const unsaved = page.getByText("Unsaved changes");
    await expect(unsaved).toBeVisible();
    const close = phone
      ? page.getByRole("link", { name: "Back to /data", exact: true })
      : page.getByRole("button", { name: "Close file" });
    await close.click();
    await page.getByRole("button", { name: "Discard changes" }).click();
    await (phone
      ? expect(page.getByRole("button", { name: "Sort: Smallest first" })).toBeVisible()
      : expect(table.getByRole("columnheader", { name: "Size" })).toHaveAttribute(
          "aria-sort",
          "ascending",
        ));

    await properties(page).click();
    await expect(editor).toBeVisible();
    await expect(editor).toContainText("motd=");
    await expect(editor).not.toContainText("discarded=yes");
    await expect(unsaved).toBeHidden();
    const line = `smoke=${Date.now()}`;
    await editor.click();
    await page.keyboard.press("ControlOrMeta+End");
    await page.keyboard.type(`\n${line}`);
    await expect(unsaved).toBeVisible();
    await page.getByRole("button", { name: "Save", exact: true }).click();
    // Save is disabled while it writes too: the write has landed once nothing is unsaved.
    await expect(unsaved).toBeHidden();
    const save = page.getByRole("button", { name: "Save", exact: true });
    await (phone ? expect(save).toHaveCount(0) : expect(save).toBeDisabled());
    // Read back from the node, not from the editor's own state: `?file=` reopens the file on reload.
    await page.reload();
    await expect(page.getByText(line)).toBeVisible();
  },
);

test("shares short panel links and keeps old file bookmarks working", async ({ page, node }) => {
  const { org, project, paper } = node;
  const home = `/o/${IdSuffix.linkCodeOf(org)}`;
  const survival = `/projects/${IdSuffix.linkCodeOf(project)}`;
  const server = `/servers/${IdSuffix.linkCodeOf(paper)}`;
  const files = `${server}/files?path=%2Fdata`;
  const lookups: string[] = [];
  page.on("request", (sent) => {
    const path = pathOf(sent.url());
    if (path.startsWith("/api/links/")) lookups.push(path);
  });
  await openHome(page);
  await expect(page.getByRole("link", { name: "survival" }).first()).toHaveAttribute(
    "href",
    survival,
  );
  await openPaper(page);
  await expect(page).toHaveURL(server);
  await page.goBack();
  await expect(page).toHaveURL(survival);
  await page.goForward();
  await expect(page.getByRole("heading", { name: "paper", level: 1 })).toBeVisible();
  expect(lookups).toEqual([]);

  await page.goto(`${node.paperPath}/files?path=%2Fdata`);
  await expect(properties(page)).toBeVisible();
  await expect(page).toHaveURL(files);
  await page.goto(home);
  await expect(page.getByRole("heading", { name: "Fake Games" })).toBeVisible();
  await page.goto(survival);
  await expect(page.getByRole("heading", { name: "survival" })).toBeVisible();
  await signInAt(page, files);
  await expect(properties(page)).toBeVisible();
  await expect(page).toHaveURL(files);
  expect(lookups).toEqual([
    `/api/links/org/${IdSuffix.linkCodeOf(org)}`,
    `/api/links/project/${IdSuffix.linkCodeOf(project)}`,
    `/api/links/unit/${IdSuffix.linkCodeOf(paper)}`,
  ]);
});

test("previews an unsaved managed file and saves only its template @mobile", async ({
  page,
  node,
  refusals,
}) => {
  const files = `/api/units/${node.paper}/managed-files`;
  const target = "/data/welcome.properties";
  const read = async () =>
    (await node.call<Schemas["ManagedFileList"]>("GET", files)).files.find(
      (file) => file.target === target,
    );
  await node.write(target, "previous");
  try {
    await page.goto(node.paperPath + "/files");
    await page.getByRole("button", { name: "New", exact: true }).click();
    await page.getByRole("menuitem", { name: /New managed file/u }).click();
    const dialog = page.getByRole("dialog", { name: /managed file/u });
    await dialog.getByLabel("File path").fill(target);
    const editor = dialog.getByRole("textbox", { name: "Contents" });
    const preview = dialog.getByRole("button", { name: "Preview", exact: true });
    const rendered = dialog.getByRole("textbox", { name: "Preview" });
    const draft = String.raw`server={{ALLOCO_SERVER}}
org={{ALLOCO_ORG}}
motd={{MOTD}}
literal=\{{NAME}}`;
    await editor.focus();
    await page.keyboard.insertText(draft);
    await preview.click();
    await expect(rendered).toHaveAttribute("aria-readonly", "true");
    await expect(rendered.locator(".cm-line")).toHaveText([
      "server=paper",
      `org=${node.orgName}`,
      "motd=Welcome to the fake node",
      "literal={{NAME}}",
    ]);
    expect(await read()).toBeUndefined();
    await dialog.getByRole("button", { name: "Edit", exact: true }).click();
    await editor.press("ControlOrMeta+z");
    await expect(editor).toHaveText("");
    await page.keyboard.insertText(draft);
    await preview.click();
    await expect(rendered).toBeVisible();
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await expect(dialog).toBeHidden();
    expect(await read()).toMatchObject({ content: draft });
    await page.getByRole("button", { name: "welcome.properties", exact: true }).click();
    const inspector = page.getByRole("region", { name: target });
    await inspector.getByRole("button", { name: "Preview", exact: true }).click();
    await expect(inspector.getByRole("textbox")).toContainText("server=paper");
    await inspector.getByRole("button", { name: "Template", exact: true }).click();
    await expect(inspector.getByRole("textbox")).toContainText("{{ALLOCO_SERVER}}");
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    await editor.press("ControlOrMeta+End");
    await page.keyboard.insertText("\nextra={{UNKNOWN}}");
    refusals.push({ method: "POST", path: files + "/preview", status: 422 });
    await preview.click();
    await expect(dialog.getByRole("alert")).toContainText("UNKNOWN");
    await expect(editor).toBeVisible();
    await editor.press("ControlOrMeta+z");
    await expect(dialog.getByRole("alert")).toHaveCount(0);
    await preview.click();
    await expect(rendered).toContainText("server=paper");
  } finally {
    await page.goto("about:blank");
    const file = await read();
    if (file) await node.call("DELETE", `${files}/${file.id}?revision=${file.revision}`);
    await node.remove(target);
  }
});

test("inserts built-in and custom variables at the managed file selection @mobile", async ({
  page,
  node,
}) => {
  await page.goto(node.paperPath + "/variables");
  await expect(page.getByRole("heading", { name: /Built-in variables/u })).toBeVisible();
  await expect(
    page.getByRole("row", { name: /ALLOCO_ORG/u }).getByText(node.orgName, { exact: true }),
  ).toBeVisible();
  await page.goto(node.paperPath + "/files");
  await page.getByRole("button", { name: "New", exact: true }).click();
  await page.getByRole("menuitem", { name: /New managed file/u }).click();
  const dialog = page.getByRole("dialog", { name: /managed file/u });
  await dialog.getByLabel("File path").fill("/data/banner.txt");
  const editor = dialog.getByRole("textbox", { name: "Contents" });
  await editor.focus();
  await page.keyboard.insertText("Welcome to ORG!");
  await editor.press("ArrowLeft");
  for (let i = 0; i < 3; i++) await editor.press("Shift+ArrowLeft");
  await dialog.getByRole("button", { name: "Variables", exact: true }).click();
  const picker = page.getByRole("dialog", { name: "Insert variable" });
  await expect(picker.getByRole("option", { name: /ALLOCO_ORG/u })).toBeVisible();
  await expect(picker.getByRole("option", { name: /ALLOCO_DOMAIN/u })).toHaveAttribute(
    "aria-disabled",
    "true",
  );
  await picker.getByPlaceholder("Search variables…").fill("org");
  await picker.getByRole("option", { name: /ALLOCO_ORG/u }).click();
  await expect(editor).toHaveText("Welcome to {{ALLOCO_ORG}}!");
  await expect(editor).toBeFocused();
  await editor.press("ControlOrMeta+z");
  await expect(editor).toHaveText("Welcome to ORG!");
  await editor.press("ControlOrMeta+End");
  await dialog.getByRole("button", { name: "Variables", exact: true }).click();
  await picker.getByPlaceholder("Search variables…").fill("MOTD");
  await expect(picker.getByRole("option", { name: /MOTD/u })).toBeVisible();
  await picker.getByPlaceholder("Search variables…").press("Enter");
  await expect(editor).toHaveText("Welcome to ORG!{{MOTD}}");
});

test("shows shell variable hints for an extensionless startup script @mobile", async ({
  page,
  node,
}) => {
  const target = "/data/run-server";
  const files = `/api/units/${node.paper}/managed-files`;
  await node.write(target, "#!/bin/sh");
  try {
    await page.goto(`${node.paperPath}/files`);
    await page.getByRole("button", { name: "New", exact: true }).click();
    await page.getByRole("menuitem", { name: /New managed file/u }).click();
    const dialog = page.getByRole("dialog", { name: /managed file/u });
    await dialog.getByLabel("File path").fill(target);
    const hint = dialog.getByText(/Shell scripts can also use/u);
    await expect(hint).toHaveCount(0);
    await dialog.getByRole("textbox", { name: "Contents" }).focus();
    await page.keyboard.insertText(
      "#!/usr/bin/env bash\nexec ./server --port={{ALLOCO_PORT_RELIABLE}}",
    );
    await expect(hint).toBeVisible();
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await page.getByRole("button", { name: "run-server", exact: true }).click();
    if (isCompactViewport(page)) {
      await page.getByRole("button", { name: "More file actions" }).click();
      await page.getByRole("menuitem", { name: /Stop managing this file/u }).click();
    } else {
      await page.getByRole("button", { name: "Stop managing this file" }).click();
    }
    const confirmation = page.getByRole("alertdialog", { name: "Stop managing this file?" });
    await expect(confirmation).toContainText("use $NAME instead of {{NAME}}");
  } finally {
    await page.goto("about:blank");
    const file = (await node.call<Schemas["ManagedFileList"]>("GET", files)).files.find(
      (item) => item.target === target,
    );
    if (file) await node.call("DELETE", `${files}/${file.id}?revision=${file.revision}`);
    await node.remove(target);
  }
});

test("highlights managed YAML in the read-only preview and the editor", async ({ page, node }) => {
  const files = `/api/units/${node.paper}/managed-files`;
  const target = "/data/application.yaml";
  const content = [
    "server:",
    '  name: "{{SERVER_NAME}}"',
    '  url: "https://{{ HOST }}{{PATH}}"',
    String.raw`  literal: '\{{LITERAL}}'`,
    String.raw`  path: 'C:\\{{FOLDER}}'`,
    "  port: 8080 # HTTP",
  ].join("\n");
  const variables = ["{{SERVER_NAME}}", "{{ HOST }}", "{{PATH}}", "{{FOLDER}}"];
  const read = async () =>
    (await node.call<Schemas["ManagedFileList"]>("GET", files)).files.find(
      (file) => file.target === target,
    );
  // On a running server the managed version only reaches the volume at the next start.
  await node.write(target, "previous: true");
  try {
    await page.goto(`${node.paperPath}/files`);
    await page.getByRole("button", { name: "New", exact: true }).click();
    await page.getByRole("menuitem", { name: /New managed file/u }).click();
    const dialog = page.getByRole("dialog", { name: /managed file/u });
    const path = dialog.getByLabel("File path");
    await path.fill("/data/new.txt");
    const editor = dialog.getByRole("textbox", { name: "Contents" });
    await editor.focus();
    await page.keyboard.insertText("scratch");
    await editor.press("Tab");
    await expect(dialog.getByRole("checkbox", { name: "Executable" })).toBeFocused();
    await path.fill(target);
    await editor.press("ControlOrMeta+z");
    await expect(editor).toHaveText("");
    await editor.focus();
    await page.keyboard.insertText(content);
    await expect(editor.getByText("server", { exact: true })).toBeVisible();
    await editor.press("Escape");
    const discard = page.getByRole("alertdialog", { name: "Discard unsaved changes?" });
    await discard.getByRole("button", { name: "Keep editing" }).click();
    await expect(discard).toBeHidden();
    await expect(editor).toContainText("SERVER_NAME");
    const highlights = editor.locator(".cm-templateVariable");
    await expect(highlights).toHaveText(variables);
    const save = dialog.getByRole("button", { name: "Save", exact: true });
    await save.click();
    await expect(dialog).toBeHidden();

    await page.getByRole("button", { name: "application.yaml", exact: true }).click();
    const preview = page.getByRole("textbox", { name: `Contents of ${target}` });
    await expect(preview).toHaveAttribute("aria-readonly", "true");
    await expect(preview.locator(".cm-templateVariable")).toHaveText(variables);
    const managed = page.getByRole("button", { name: "Managed by Alloco" });
    await managed.click();
    await expect(page.getByRole("dialog", { name: "Managed file details" })).toContainText(
      "before each start",
    );
    await page.keyboard.press("Escape");
    const comment = preview.getByText("# HTTP", { exact: true });
    await expect(comment).toBeVisible();
    const color = await comment.evaluate((element) => getComputedStyle(element).color);
    await expect(preview.getByText("server", { exact: true })).not.toHaveCSS("color", color);

    await page.getByRole("button", { name: "Edit", exact: true }).click();
    await expect(editor.getByText("server", { exact: true })).toBeVisible();
    await expect(highlights).toHaveText(variables);
    await editor.press("ControlOrMeta+End");
    await page.keyboard.type(" port");
    await save.click();
    await expect(dialog).toBeHidden();
    expect(await read()).toMatchObject({ content: `${content} port` });
    const reads: string[] = [];
    page.on("request", (req) => {
      if (pathOf(req.url()) === `/api/units/${node.paper}/files/content`) reads.push(req.url());
    });
    const remove = page.getByRole("button", { name: "Stop managing this file" });
    await remove.click();
    const confirmation = page.getByRole("alertdialog", { name: "Stop managing this file?" });
    await confirmation.getByRole("button", { name: "Cancel" }).click();
    await expect(preview).toBeVisible();
    await remove.click();
    await confirmation.getByRole("button", { name: "Stop managing" }).click();
    await expect(page.getByRole("button", { name: "Close file" })).toBeHidden();
    await expect(page).not.toHaveURL(/[?&]file=/u);
    expect(await read()).toBeUndefined();
    expect(reads).toEqual([]);
  } finally {
    const file = await read();
    if (file) await node.call("DELETE", `${files}/${file.id}?revision=${file.revision}`);
    await node.remove(target);
  }
});

/** Records `navigator.clipboard.writeText` calls on `document.body.dataset.copied`. */
const mockClipboard = (page: Page) =>
  page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: async (text: string) => {
          document.body.dataset["copied"] = text;
        },
      },
    });
  });

test("sorts files by size and copies a complete path from a long row @phone", async ({
  page,
  node,
}) => {
  const name = `survival-world-region-backup-for-the-northern-islands-${Date.now()}.tar.gz`;
  const path = `/data/${name}`;
  await node.write(path, "x".repeat(8192));
  try {
    await mockClipboard(page);
    await page.goto(`${node.paperPath}/files`);
    const table = page.getByRole("table");
    await expect(page.getByRole("navigation", { name: "Folder path" })).toBeVisible();
    // A phone's rows have no columns: one control says how they are sorted.
    await expect(table.getByRole("columnheader")).toHaveCount(0);
    await page.getByRole("button", { name: "Sort: Name, A to Z" }).click();
    await page.getByRole("menuitemcheckbox", { name: "Largest first" }).click();
    const sorted = page.getByRole("button", { name: "Sort: Largest first" });
    await expect(sorted).toBeVisible();
    const action = table.getByRole("button", { name: `Actions for ${name}` });
    await expect(action).toBeInViewport();
    const names = await table.locator("tbody tr").allTextContents();
    expect(names.findIndex((text) => text.includes(name))).toBeLessThan(
      names.findIndex((text) => text.includes("server.properties")),
    );
    await action.click();
    await page.getByRole("menuitem", { name: "Copy path" }).click();
    await expect(page.locator("body")).toHaveAttribute("data-copied", path);
    await table.getByRole("button", { name, exact: true }).click();
    // Back finds the folder sorted as it was left.
    await page.getByRole("link", { name: "Back to /data", exact: true }).click();
    await expect(sorted).toBeVisible();
  } finally {
    // Leaves first: the page would read again what is removed under it.
    await page.goto("about:blank");
    await node.remove(path);
  }
});

test("asks before an upload replaces a file that appeared after the folder was listed", async ({
  page,
  node,
  refusals,
}) => {
  const name = `appeared-${Date.now()}.txt`;
  refusals.push({ method: "POST", path: `/api/units/${node.paper}/uploads`, status: 409 });
  await page.goto(`${node.paperPath}/files?path=%2Fdata`);
  await expect(page.getByRole("button", { name: "server.properties", exact: true })).toBeVisible();
  // Someone else writes the same name after the folder was listed here.
  await node.write(`/data/${name}`, "theirs");
  await page
    .locator("input[type=file]")
    .setInputFiles({ name, mimeType: "text/plain", buffer: Buffer.from("mine") });
  const replace = page.getByRole("alertdialog", { name: `Replace ${name}?` });
  await expect(replace).toBeVisible();
  expect(await node.read(`/data/${name}`)).toBe("theirs");
  await replace.getByRole("button", { name: "Replace", exact: true }).click();
  await expect(page.getByText("File uploaded")).toBeVisible();
  expect(await node.read(`/data/${name}`)).toBe("mine");
  await node.remove(`/data/${name}`);
});

test("keeps a batch upload in its original folder after navigation", async ({ page, node }) => {
  const folder = `batch-${Date.now()}`;
  const path = `/data/${folder}`;
  const target = `${path}/readme.txt`;
  await node.call("POST", `/api/units/${node.paper}/files/mkdir`, { path });
  let release = () => {};
  try {
    await node.write(target, "before");
    await page.goto(`${node.paperPath}/files?path=${encodeURIComponent(path)}`);
    await expect(page.getByRole("button", { name: "Actions for readme.txt" })).toBeVisible();
    const uploads = `**/api/units/${node.paper}/uploads`;
    release = await holdRoute(page, uploads, { times: 1 });
    const started = page.waitForRequest(uploads);
    await page.locator("input[type=file]").setInputFiles([
      { name: "first.txt", mimeType: "text/plain", buffer: Buffer.from("first") },
      { name: "readme.txt", mimeType: "text/plain", buffer: Buffer.from("after") },
    ]);
    await started;
    await page
      .getByRole("navigation", { name: "Folder path" })
      .getByRole("button", { name: "/data" })
      .click();
    await expect(page.getByRole("button", { name: "Actions for server.properties" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Upload", exact: true })).toBeDisabled();
    release();
    const prompt = page.getByRole("alertdialog", { name: "Replace readme.txt?" });
    await expect(prompt).toContainText(target);
    await prompt.getByRole("button", { name: "Replace", exact: true }).click();
    await expect.poll(() => node.read(target)).toBe("after");
    expect(await node.read(`${path}/first.txt`)).toBe("first");
  } finally {
    release();
    await page.goto("about:blank");
    await node.remove(path);
  }
});

test("asks before an extraction replaces what is already in the folder", async ({ page, node }) => {
  const name = `smoke-${Date.now()}.tar`;
  const attempts: unknown[] = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/files/extract")) attempts.push(request.postDataJSON());
  });
  await node.write(`/data/${name}`, "an archive");
  try {
    await page.goto(`${node.paperPath}/files?path=%2Fdata`);
    await page.getByRole("button", { name: `Actions for ${name}` }).click();
    await page.getByRole("menuitem", { name: "Extract here", exact: true }).click();
    // The node found an entry of the archive already there: nothing lands until the person says.
    const replace = page.getByRole("alertdialog", {
      name: "Replace 1 item with archive contents?",
    });
    await expect(replace).toBeVisible();
    expect(attempts).toMatchObject([{ replace: false }]);
    await replace.getByRole("button", { name: "Replace and extract", exact: true }).click();
    await expect(replace).toBeHidden();
    expect(attempts).toMatchObject([{ replace: false }, { replace: true }]);
    await expect(page.getByText("Archive extracted")).toBeVisible();
  } finally {
    await node.remove(`/data/${name}`);
  }
});

test("streams a file too large for the editor to disk", async ({ page, node }) => {
  const name = `world-${Date.now()}.mca`;
  const bytes = 9 * 1024 * 1024;
  await node.upload(`/data/${name}`, Buffer.alloc(bytes, 7));
  try {
    await page.goto(`${node.paperPath}/files?path=%2Fdata`);
    await page.getByRole("button", { name: `Actions for ${name}` }).click();
    const downloading = page.waitForEvent("download");
    await page.getByRole("menuitem", { name: "Download", exact: true }).click();
    const download = await downloading;
    expect(download.suggestedFilename()).toBe(name);
    expect((await NodeFSP.stat(await download.path())).size).toBe(bytes);
  } finally {
    await node.remove(`/data/${name}`);
  }
});

test("keeps unsaved text when the file on disk turns into bytes the editor cannot show", async ({
  page,
  node,
  refusals,
}) => {
  const original = await node.read("/data/server.properties");
  refusals.push({ method: "PUT", path: `/api/units/${node.paper}/files/content`, status: 409 });
  try {
    await page.goto(`${node.paperPath}/files`);
    await properties(page).click();
    const editor = page.getByRole("textbox").filter({ hasText: "motd=" }).first();
    await expect(editor).toBeVisible();
    await editor.click();
    await page.keyboard.press("ControlOrMeta+End");
    await page.keyboard.type("\nkept=yes");
    await expect(page.getByText("Unsaved changes")).toBeVisible();
    // The server rewrites it as binary meanwhile: the save is refused, the text stays.
    await node.write("/data/server.properties", Buffer.from([0x00, 0xff, 0x03]));
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("Save your edits as a new file or copy the text")).toBeVisible();
    await expect(page.getByText("kept=yes")).toBeVisible();
    await expect(page.getByText("Unsaved changes")).toBeVisible();
    // Overwriting is a deliberate click, and replaces only the bytes that read found.
    await page.getByRole("button", { name: "Overwrite", exact: true }).click();
    await expect(page.getByText("Unsaved changes")).toBeHidden();
    expect(await node.read("/data/server.properties")).toContain("kept=yes");
  } finally {
    await node.write("/data/server.properties", original);
  }
});

test("keeps a resources edit on top of what someone else saves meanwhile", async ({
  page,
  node,
}) => {
  const before = await node.unit();
  try {
    await page.goto(`${node.paperPath}/settings`);
    await page.getByRole("button", { name: "Edit resources", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Edit resources" });
    await expect(dialog.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
    const processes = dialog.getByRole("spinbutton", { name: "Processes", exact: true });
    await expect(processes).toHaveValue(String(before.limits.pidsLimit));
    await dialog.getByRole("slider").first().press("ArrowRight");
    // Someone else raises the process limit while this dialog is open.
    const theirs = before.limits.pidsLimit + 11;
    await node.patch({
      revision: before.revision,
      limits: { ...before.limits, pidsLimit: theirs },
    });
    await expect(dialog.getByText("changed while you were editing")).toBeVisible();
    await expect(processes).toHaveValue(String(theirs));
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await expect(dialog).toBeHidden();
    const after = await node.unit();
    expect(after.limits.pidsLimit).toBe(theirs);
    expect(after.limits.cpuMillis).not.toBe(before.limits.cpuMillis);
  } finally {
    const now = await node.unit();
    await node.patch({ revision: now.revision, limits: before.limits });
  }
});

test("keeps a variable draft when a phone rotates @phone", async ({ page, node }) => {
  for (const owner of [node.paperPath, node.projectPath]) {
    const portrait = { width: 390, height: 844 };
    await page.setViewportSize(portrait);
    await page.goto(`${owner}/variables`);
    await page.getByRole("button", { name: "Add variable", exact: true }).click();
    const value = page
      .getByRole("dialog", { name: "Add variable" })
      .getByLabel("Value", { exact: true });
    await value.fill("keep me");
    // On its side, a phone keeps the phone's shell.
    await page.setViewportSize({ width: 844, height: 390 });
    await value.blur();
    await expect(page.locator("html")).toHaveAttribute("data-shell", "phone");
    await expect(value).toHaveValue("keep me");
    await page.setViewportSize(portrait);
    await expect(value).toHaveValue("keep me");
    await value.clear();
    await page.getByRole("button", { name: "Close", exact: true }).click();
  }
});

test("saves a variable once however often Save is pressed, never over a change made meanwhile", async ({
  page,
  node,
  refusals,
}) => {
  const vars = `/api/units/${node.paper}/variables`;
  const key = `SMOKE_${Date.now()}`;
  type Listed = { variables: Array<{ key: string; value: string | null; revision: number }> };
  const read = async () =>
    (await node.call<Listed>("GET", vars)).variables.find((v) => v.key === key);
  const set = (value: string, revision: number | null) =>
    node.call("POST", vars, { edits: [{ op: "set", key, kind: "value", value, revision }] });
  await set("original\nsecond line", null);
  refusals.push({ method: "POST", path: vars, status: 409 });
  // The first save is held until both clicks landed, so the second cannot slip in after it.
  // So is the read of their change, or the dialog would know of it and offer to replace it.
  let posts = 0;
  let theirs = false;
  const held = Promise.withResolvers<void>();
  await page.route(`**${vars}`, async (route) => {
    const first = route.request().method() === "POST" ? ++posts === 1 : theirs;
    if (first) await held.promise;
    await route.continue();
  });
  try {
    await page.goto(`${node.paperPath}/variables`);
    await page.getByRole("button", { name: `Actions for ${key}` }).click();
    await page.getByRole("menuitem", { name: "Edit…", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: `Edit ${key}` });
    const value = dialog.getByLabel("Value", { exact: true });
    await expect(value).toHaveValue("original\nsecond line");
    await value.fill("mine\nsecond line");
    // Someone else changes it while this dialog is open.
    theirs = true;
    await set("theirs", (await read())?.revision ?? null);
    await dialog.getByRole("button", { name: "Save", exact: true }).dblclick();
    held.resolve();
    await expect(dialog.getByText(`${key} changed`)).toBeVisible();
    await expect(dialog.getByText(/^Current value: theirs\./u)).toBeVisible();
    expect(posts).toBe(1);
    expect((await read())?.value).toBe("theirs");
    // Saving again is the person's decision, made with theirs on screen.
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await expect(dialog).toBeHidden();
    expect((await read())?.value).toBe("mine\nsecond line");
  } finally {
    held.resolve();
    const now = await read();
    if (now !== undefined) {
      await node.call("POST", vars, { edits: [{ op: "remove", key, revision: now.revision }] });
    }
  }
});

test("generates a secret, and goes back to a typed value @mobile @idle", async ({
  page,
  node,
  isMobile,
}) => {
  const vars = `/api/units/${node.paper}/variables`;
  const key = `SMOKE_GENERATED_${Date.now()}`;
  type Listed = { variables: Array<{ key: string; kind: string; revision: number }> };
  const read = async () =>
    (await node.call<Listed>("GET", vars)).variables.find((v) => v.key === key);
  try {
    await page.goto(`${node.paperPath}/variables`);
    await page.getByRole("button", { name: "Add variable", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Add variable" });
    const secret = dialog.getByRole("checkbox", { name: "Secret" });
    const generate = dialog.getByRole("checkbox", { name: "Generate a random value" });
    const value = dialog.getByLabel("Value", { exact: true });
    await dialog.getByLabel("Name", { exact: true }).fill(key);
    await secret.click();
    await generate.click();
    await expect(value).toBeHidden();
    await secret.click();
    await value.fill("typed");
    await secret.click();
    await expect(generate).not.toBeChecked();
    await expect(value).toHaveValue("typed");
    // A finger just below one box means that box, not the next.
    const box = await generate.boundingBox();
    if (box === null) throw new Error("the box is on screen");
    await page.mouse.click(box.x + box.width / 2, box.y + box.height + (isMobile ? 12 : 6));
    await expect(generate).toBeChecked();
    await expect(secret).toBeChecked();
    await dialog.getByRole("button", { name: "Add", exact: true }).click();
    await expect(dialog).toBeHidden();
    expect(await read()).toMatchObject({ kind: "secret", value: null });
  } finally {
    const now = await read();
    if (now !== undefined) {
      await node.call("POST", vars, { edits: [{ op: "remove", key, revision: now.revision }] });
    }
  }
});

test("overrides a project secret and restores inheritance without revealing it", async ({
  page,
  node,
}) => {
  const project = `/api/projects/${node.project}/variables`;
  const unit = `/api/units/${node.paper}/variables`;
  const key = `SMOKE_SECRET_${Date.now()}`;
  type Listed = {
    variables: Array<{ key: string; kind: string; value: string | null; revision: number }>;
  };
  const read = async (path: string) =>
    (await node.call<Listed>("GET", path)).variables.find((v) => v.key === key);
  let reveals = 0;
  page.on("request", (req) => {
    if (req.url().endsWith(`/variables/${key}/reveal`)) reveals++;
  });
  await node.call("POST", project, {
    edits: [{ op: "set", key, kind: "secret", value: "project fixture", revision: null }],
  });
  try {
    const original = await read(project);
    await page.goto(`${node.paperPath}/variables`);
    const menu = page.getByRole("button", { name: `Actions for ${key}` });
    const row = page.getByRole("row").filter({ has: menu });
    await expect(row).toContainText("Project");
    await menu.click();
    await page.getByRole("menuitem", { name: "Override…", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: `Override ${key}` });
    const input = dialog.getByLabel("Value", { exact: true });
    await expect(input).toHaveAttribute("type", "password");
    await expect(input).toHaveValue("");
    await expect(dialog.getByRole("checkbox", { name: /Secret/u })).toBeChecked();
    await input.fill("server fixture");
    await dialog.getByRole("button", { name: "Override", exact: true }).click();
    await expect(row).toContainText("Override");
    expect(await read(unit)).toMatchObject({ kind: "secret", value: null });
    await menu.click();
    await page.getByRole("menuitem", { name: "Use project value…" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Remove override" }).click();
    await expect(row).toContainText("Project");
    expect(await read(unit)).toBeUndefined();
    expect(await read(project)).toEqual(original);
    expect(reveals).toBe(0);
  } finally {
    await page.goto("about:blank");
    for (const path of [unit, project]) {
      const current = await read(path);
      if (current !== undefined) {
        await node.call("POST", path, {
          edits: [{ op: "remove", key, revision: current.revision }],
        });
      }
    }
  }
});

test("keeps the page and its unsaved text while the node does not answer, and says so", async ({
  page,
  node,
  refusals,
}) => {
  for (const path of ["/api/me", "/api/events", `/api/orgs/${node.org}`]) {
    refusals.push({ method: "GET", path, status: 503 });
  }
  await page.goto(`${node.paperPath}/files`);
  await properties(page).click();
  const editor = page.getByRole("textbox").filter({ hasText: "motd=" }).first();
  await editor.click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type("\nunsaved=kept");
  await expect(page.getByText("Unsaved changes")).toBeVisible();
  // The node behind its gateway restarts: who is signed in, the organisation and its streams
  // answer 503 until it is back.
  const down = (route: import("@playwright/test").Route) =>
    route.fulfill({ status: 503, contentType: "application/problem+json", body: "{}" });
  await page.route("**/api/me", down);
  await page.route("**/api/events?**", down);
  await page.route(`**/api/orgs/${node.org}`, down);
  // Back online, the streams open again: into the outage.
  await page.evaluate(() => globalThis.dispatchEvent(new Event("online")));
  const notice = page.getByRole("status").filter({ hasText: /^Reconnecting$/u });
  await expect(notice).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText("unsaved=kept")).toBeVisible();
  await expect(page.getByText("Unsaved changes")).toBeVisible();
  await page.unrouteAll({ behavior: "wait" });
  await expect(notice).toBeHidden({ timeout: 30_000 });
  await expect(page.getByText("unsaved=kept")).toBeVisible();
});

/** Minimal valid recipe YAML for fake-node tests, with optional sections appended at the end. */
const recipeYaml = (
  slug: string,
  name: string,
  extra: ReadonlyArray<string> = [],
  options: {
    readonly console?: boolean;
    readonly description?: string;
    readonly notes?: string;
  } = {},
) =>
  [
    `slug: ${slug}`,
    `name: ${name}`,
    ...(options.description === undefined ? [] : [`description: ${options.description}`]),
    ...(options.notes === undefined ? [] : [`notes: ${options.notes}`]),
    "runtime:",
    "  image: registry.example/paper@sha256:fake",
    "  user: { uid: 1000, gid: 1000 }",
    '  cmd: ["java", "-jar", "paper.jar"]',
    "  workingDir: /data",
    ...(options.console ? ["  console: true"] : []),
    "volumes:",
    "  - { name: data, target: /data, sizeGiB: 1 }",
    ...extra,
  ].join("\n");

test("shows a manual backup that committed even when its HTTP reply is lost", async ({
  page,
  node,
  refusals,
}) => {
  type Listed = { backups: Array<{ id: string; state: string; volume: { id: string } }> };
  const backupsOf = async () =>
    (await node.call<Listed>("GET", `/api/projects/${node.project}/backups`)).backups.filter(
      (backup) => backup.volume.id === node.world,
    );
  const waitIdle = () =>
    expect
      .poll(async () => (await backupsOf()).every((backup) => backup.state !== "running"), {
        timeout: 20_000,
      })
      .toBe(true);
  // Wait out any backup still running from an earlier flow so the volume lock is free.
  await waitIdle();
  const before = await backupsOf();
  const beforeIds = new Set(before.map((backup) => backup.id));
  const backupPath = `/api/volumes/${node.world}/backups`;
  refusals.push({ method: "POST", path: backupPath, status: 0 });
  let posts = 0;
  let committedStatus = 0;
  await page.route(`**${backupPath}`, async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    posts += 1;
    // Forward to the real node so the backup commits, then drop the HTTP reply back to the browser.
    const answer = await route.fetch();
    committedStatus = answer.status();
    await route.abort("failed");
  });
  try {
    await page.goto(`${node.paperPath}/backups`);
    const backUp = page.getByRole("button", { name: "Back up now", exact: true });
    const rows = page.getByRole("button", { name: /^Backup actions for /u });
    await expect(backUp).toBeVisible();
    if (before.length === 0) await expect(page.getByText("No backups yet")).toBeVisible();
    else await expect(rows).toHaveCount(before.length);
    // The organisation's policies stay in its settings, out of a server's way.
    await expect(page.getByText("Backup policies")).toHaveCount(0);
    await backUp.click();
    // The dropped reply surfaces cleanly without duplicate-submitting or wedging the button.
    await expect(
      page
        .locator('[role="alert"], [aria-live="assertive"]')
        .getByText("The change may have been made."),
    ).toBeVisible();
    await expect(backUp).toBeEnabled();
    expect(committedStatus).toBe(202);
    expect(posts).toBe(1);
    // Live SSE reconciles the committed backup onto the page without another submission.
    await expect(rows).toHaveCount(before.length + 1, { timeout: 20_000 });
    expect(posts).toBe(1);
    await expect
      .poll(
        async () => {
          const added = (await backupsOf()).filter((backup) => !beforeIds.has(backup.id));
          return added.length === 1 ? added[0]?.state : `count:${added.length}`;
        },
        { timeout: 20_000 },
      )
      .toBe("done");
  } finally {
    await page.unrouteAll({ behavior: "wait" });
    await page.goto("about:blank");
    await waitIdle();
    for (const backup of await backupsOf()) {
      if (!beforeIds.has(backup.id)) {
        await node.call("DELETE", `/api/backups/${backup.id}`);
      }
    }
  }
});

test("keeps recipe port exposure when reopening and disables HTTP for UDP @mobile", async ({
  page,
}) => {
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await page.goto("/recipes");
  await button("New recipe").click();
  await button("Add port").click();
  await page.getByRole("textbox", { name: "Number" }).fill("7777");
  const dialog = page.getByRole("dialog");
  const choice = (name: string) => dialog.getByText(name, { exact: true });
  await expect(choice("Public port")).toHaveAttribute("aria-pressed", "true");
  await choice("Private").click();
  await expect(choice("Private")).toHaveAttribute("aria-pressed", "true");
  await choice("Domain (HTTP)").click();
  await expect(choice("Domain (HTTP)")).toHaveAttribute("aria-pressed", "true");
  await dialog.locator('[data-slot="select-trigger"]').click();
  await page.getByRole("option", { name: "UDP" }).click();
  await expect(choice("Private")).toHaveAttribute("aria-pressed", "true");
  await expect(choice("Domain (HTTP)")).toBeDisabled();
  await choice("Public port").click();
  await button("Done").click();
  await page.getByRole("button", { name: /^Port game/u }).click();
  await expect(choice("Public port")).toHaveAttribute("aria-pressed", "true");
});

test("imports a recipe, inspects its defaults, and deploys a saved revision", async ({
  page,
  node,
}) => {
  const stamp = Date.now().toString(36);
  const slug = `relay-${stamp}`;
  const name = `Relay ${stamp}`;
  const yaml = recipeYaml(
    slug,
    name,
    [
      "ports:",
      "  - { name: game, containerPort: 6567 }",
      "  - { name: udp, containerPort: 6567, protocol: udp }",
      "install: []",
    ],
    { description: "Example game relay", notes: "Open the relay port first" },
  );
  await page.goto("/recipes");
  const main = page.getByRole("main");
  await main.getByRole("button", { name: "New recipe" }).click();
  await main.getByRole("button", { name: "YAML", exact: true }).click();
  await main
    .getByLabel("Recipe file")
    .setInputFiles({ name: "relay.yaml", mimeType: "application/yaml", buffer: Buffer.from(yaml) });
  await page.getByRole("alertdialog").getByRole("button", { name: "Replace draft" }).click();
  await main.getByRole("button", { name: "Form", exact: true }).click();
  await expect(main.getByRole("button", { name: /^Port game 6567\/tcp/u })).toBeVisible();
  // Leaving asks first; staying keeps the draft.
  await page.getByRole("link", { name: "Recipes" }).first().click();
  await page.getByRole("button", { name: "Keep editing" }).click();
  const creation = () =>
    page.waitForResponse(
      (response) =>
        response.request().method() === "POST" && response.url().endsWith("/api/recipes"),
    );
  const created = creation();
  await main.getByRole("button", { name: "Review and create" }).click();
  await page.getByRole("button", { name: "Create recipe" }).click();
  const { id } = (await (await created).json()) as { id: string };
  try {
    await expect(main.getByRole("heading", { level: 1, name })).toBeVisible();
    await expect(main.getByRole("button", { name: /^Port udp 6567\/udp/u })).toBeVisible();
    await main.getByRole("button", { name: "YAML", exact: true }).click();
    const editor = main.getByRole("textbox", { name: `YAML of ${name}` });
    await editor.press("Control+End");
    await page.keyboard.insertText("[");
    await expect(main.getByRole("alert")).toBeVisible();
    await expect(main.getByRole("button", { name: "Form", exact: true })).toBeDisabled();
    await editor.press("Backspace");
    await page.keyboard.insertText(" # stable");
    await main.getByRole("link", { name: "Revisions" }).click();
    await expect(page).toHaveURL(/\?tab=revisions$/u);
    await expect(main.getByRole("button", { name: `Deploy ${name}` })).toBeDisabled();
    await main
      .getByRole("navigation", { name: "Recipe sections" })
      .getByRole("link", { name: /Recipe/u })
      .click();
    await main.getByRole("button", { name: "YAML", exact: true }).click();
    await expect(editor).toContainText("stable");
    await main.getByRole("button", { name: "Review and save" }).click();
    const review = page.getByRole("dialog", { name: "Review changes" });
    await expect(review).toContainText("Only comments or formatting changed.");
    await review.getByRole("button", { name: "Save revision 2" }).click();
    await expect(main.getByText("Revision 2", { exact: true })).toBeVisible();
    await main.getByRole("link", { name: "Revisions" }).click();
    await main.getByRole("button", { name: /#1/u }).click();
    await expect(main.getByText("Revision #1 to #2")).toBeVisible();
    await page.keyboard.press("Escape");
    const previous = main.getByRole("button", { name: /#1/u });
    await expect(previous).toBeFocused();
    await previous.click();
    await main.getByRole("button", { name: "Revert to revision #1" }).click();
    await page.getByRole("button", { name: "Revert to #1", exact: true }).click();
    await expect(main.getByText("Revision 3", { exact: true })).toBeVisible();
    await main.getByRole("button", { name: `Actions for ${name}` }).click();
    await page.getByRole("menuitem", { name: "Duplicate" }).click();
    await expect(
      main.getByRole("button", { name: new RegExp(`^Name ${name} copy`, "u") }),
    ).toBeVisible();
    const copied = creation();
    await main.getByRole("button", { name: "Review and create" }).click();
    await page.getByRole("button", { name: "Create recipe" }).click();
    const copy = (await (await copied).json()) as { id: string; slug: string };
    try {
      expect(copy.slug).toBe(`${slug}-copy`);
      await expect(main.getByRole("heading", { level: 1, name: `${name} copy` })).toBeVisible();
    } finally {
      await page.goto("about:blank");
      await node.call("DELETE", `/api/recipes/${copy.id}`);
    }
    await page.goto("/recipes");
    const search = main.getByRole("textbox", { name: "Search recipes" });
    await search.fill("example game relay");
    await expect(main.getByRole("link", { name, exact: true })).toBeVisible();
    await search.press("Enter");
    await main.getByRole("button", { name: `Deploy ${name}` }).click();
    await expect(main.getByRole("heading", { level: 2, name: "Basics" })).toBeVisible();
    await expect(main.getByText(name, { exact: true })).toBeVisible();
    // What the recipe says to know before and after it starts is in its notes: Basics shows them.
    await expect(main.getByText("Open the relay port first", { exact: true })).toBeVisible();
  } finally {
    await node.call("DELETE", `/api/recipes/${id}`);
  }
});

test("reviews the Grafana recipe, resets the new server form, and selects startup dependencies", async ({
  page,
  node,
}) => {
  await page.goto(`${node.projectPath}/new`);
  const main = page.getByRole("main");
  const next = main.getByRole("button", { name: "Next", exact: true });
  const filter = main.getByLabel("Find a source");
  await filter.fill("not-a-source");
  await expect(main.getByText("No matching sources")).toBeVisible();
  await expect(next).toHaveCount(0);
  await filter.fill("grafana/grafana");
  const grafana = main.getByRole("button", { name: /^Grafana/u });
  await expect(grafana).toBeEnabled();
  await grafana.press("Enter");
  await expect(main.getByRole("heading", { name: "Basics", level: 2 })).toBeFocused();
  await main.getByLabel("Name", { exact: true }).fill("grafana");
  await expect(main.getByText(/Leave blank to generate a secret/u)).toBeVisible();
  await next.click();
  await main.getByRole("button", { name: "Customize resources & network" }).click();
  await expect(main.getByLabel("Volume name", { exact: true })).toHaveValue("grafana_data");
  await next.click();
  const variables = main.getByRole("list", { name: "Environment variables" });
  for (const key of ["USER", "TOKEN"]) {
    await main.getByRole("button", { name: "Add variable" }).click();
    await variables.getByLabel("Name", { exact: true }).last().fill(key);
  }
  await variables.getByRole("checkbox", { name: "Secret" }).last().click();
  await variables.getByRole("button", { name: "Generate a value for TOKEN" }).click();
  const password = main.getByLabel("Value of TOKEN", { exact: true });
  await expect(password).not.toHaveValue("");
  const generated = await password.inputValue();
  await expect(password).toHaveAttribute("type", "password");
  await variables.getByRole("checkbox", { name: "Secret" }).first().click();
  await variables.getByRole("button", { name: "Show USER" }).click();
  await variables.getByRole("button", { name: "Remove variable USER" }).click();
  await expect(password).toHaveAttribute("type", "password");
  await next.click();
  await expect(main.getByRole("heading", { name: "Review" })).toBeFocused();
  await expect(main.getByText("TOKEN=(secret)")).toBeVisible();
  await expect(main).not.toContainText(generated);
  const reset = main.getByRole("button", { name: "Reset form" });
  await reset.click();
  await page.getByRole("button", { name: "Keep editing" }).click();
  await main.getByRole("button", { name: "Network", exact: true }).click();
  await expect(password).toHaveValue(generated);
  await reset.click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Reset form" }).click();
  await expect(reset).toHaveCount(0);
  await main.getByRole("button", { name: "Custom image" }).click();
  await expect(main.getByLabel("Image", { exact: true })).toHaveValue("");
  await expect(main.getByText("Enter a container image.")).toBeVisible();

  await main.getByRole("button", { name: "Back", exact: true }).click();
  await main
    .getByRole("button", { name: /^Caddy/iu })
    .first()
    .click();
  await main.getByLabel("Name", { exact: true }).fill("startup-test");
  await next.click();
  await main.getByRole("button", { name: "Customize resources & network" }).click();
  await next.click();
  const pick = page.getByRole("button", { name: "Choose servers to wait for" });
  await pick.click();
  const dialog = page.getByRole("dialog", { name: "Wait for" });
  const find = dialog.getByRole("textbox", { name: "Find a project or server" });
  await find.fill("LOBBY");
  await dialog.getByRole("checkbox", { name: "lobby", exact: true }).click();
  await dialog.getByRole("button", { name: "Done" }).click();
  const remove = page.getByRole("button", { name: "Remove survival / lobby" });
  await expect(remove).toBeVisible();
  await pick.click();
  await expect(dialog.getByRole("checkbox", { name: "lobby", exact: true })).toBeChecked();
  // The list keeps its height whatever a search leaves, and Escape clears it before it closes.
  const height = (await dialog.boundingBox())?.height;
  await find.fill("no such server");
  await expect(dialog.getByText("No matching servers.")).toBeVisible();
  expect((await dialog.boundingBox())?.height).toBe(height);
  await page.keyboard.press("Escape");
  await expect(find).toHaveValue("");
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await remove.click();
  await expect(remove).toHaveCount(0);
});

const dropCreatedServer = async (node: WorkerNode, name: string, volumeName: string) => {
  const { units } = await node.call<{ units: Array<{ id: string; name: string }> }>(
    "GET",
    `/api/projects/${node.project}/units`,
  );
  const made = units.find((unit) => unit.name === name);
  if (made !== undefined) await node.deleteUnit(made.id);
  const { volumes } = await node.call<{ volumes: Array<{ id: string; name: string }> }>(
    "GET",
    `/api/projects/${node.project}/volumes`,
  );
  const volume = volumes.find((each) => each.name === volumeName);
  if (volume !== undefined)
    await node.call("DELETE", `/api/volumes/${volume.id}?deleteBackups=true`);
};

test(
  "creates a game server through the quick path, its port published",
  { tag: "@mobile" },
  async ({ page, node, isMobile }) => {
    const stamp = Date.now().toString(36);
    const slug = `smoke-quick-${stamp}`;
    const name = `quick-${stamp}`;
    const recipe = await node.call<{ id: string }>("POST", "/api/recipes", {
      slug,
      name: `Quick ${stamp}`,
      yaml: recipeYaml(
        slug,
        `Quick ${stamp}`,
        [
          "limits: { cpuMillis: 500, memoryMiB: 512 }",
          "ports:",
          "  - { name: game, containerPort: 25565 }",
          "variables:",
          '  ACCEPT_EULA: { description: "Accept the EULA.", type: boolean, required: true }',
          '  SLOTS: { type: integer, min: 1, max: 20, default: "10" }',
          "install:",
          '  - { name: Download, shell: { script: "echo downloading" } }',
        ],
        { console: true },
      ),
    });
    const range = await node.call<{ id: string }>("POST", `/api/orgs/${node.org}/port-ranges`, {
      fromPort: 45000,
      toPort: 45009,
    });
    try {
      const path = `${node.projectPath}/new`;
      const next = page.getByRole("button", { name: "Next", exact: true });
      if (isMobile) {
        // A visible recipe must not seed its default port before the allocations arrive.
        const releasePorts = await holdRoute(page, `**/api/orgs/${node.org}`, { times: 1 });
        await page.goto(path);
        const choice = page.getByRole("button", { name: new RegExp(`Quick ${stamp}`, "u") });
        try {
          await expect(choice).toBeDisabled();
        } finally {
          releasePorts();
        }
        await choice.click();
      } else {
        const releaseRecipes = await holdRoute(page, "**/api/recipes?*", { times: 1 });
        await page.goto(`${path}?recipe=${recipe.id}`);
        await expect(page.getByText("Loading source…")).toBeVisible();
        await expect(page.getByLabel("Image", { exact: true })).toHaveCount(0);
        releaseRecipes();
      }
      // Recipes skip resources and network: three steps, the new one announced by its heading.
      await expect(page.getByRole("heading", { name: "Basics", level: 2 })).toBeFocused();
      await expect(page.getByText("Step 2 of 3")).toBeVisible();
      await page.getByLabel("Name", { exact: true }).fill(name);
      await expect(page.getByText("Tick “Accept the EULA.” to continue.")).toBeVisible();
      await expect(next).toBeDisabled();
      // The checkbox's label holds its input, so clicking the words ticks it as a person would.
      await page.locator("label").filter({ hasText: "Accept the EULA." }).click();
      await expect(next).toBeEnabled();
      await next.click();
      await expect(page.getByText("Step 3 of 3")).toBeVisible();
      await expect(
        page.getByText(/^25565\/tcp, public: open to the internet on port 4500\d$/u),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Customize resources & network" }),
      ).toBeVisible();
      await page.getByRole("button", { name: "Create server", exact: true }).click();
      await page.getByRole("button", { name: "Open server", exact: true }).click();
      await expect(page.getByRole("heading", { name, level: 1 })).toBeVisible();
      await expect(
        page.getByRole("button", { name: /^Copy 203\.0\.113\.7:4500\d, public port$/u }).first(),
      ).toBeVisible();
      // The Variables tab edits a recipe's typed variable through its typed control.
      const listed = await node.call<{ units: Array<{ id: string; name: string }> }>(
        "GET",
        `/api/projects/${node.project}/units`,
      );
      const server = listed.units.find((unit) => unit.name === name);
      await page.goto(`${node.orgPath}/servers/${server?.id ?? ""}/variables`);
      await page.getByRole("button", { name: "Actions for SLOTS" }).click();
      await page.getByRole("menuitem", { name: "Edit…", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "Edit SLOTS" });
      await expect(dialog.getByText("Recipe whole number, 1 to 20")).toBeVisible();
      await expect(dialog.getByRole("checkbox", { name: /Secret/u })).toHaveCount(0);
      const slots = dialog.getByRole("spinbutton", { name: "Value" });
      await slots.fill("30");
      await expect(dialog.getByText("SLOTS must be between 1 and 20.")).toBeVisible();
      await expect(dialog.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
      await slots.fill("12");
      await dialog.getByRole("button", { name: "Save", exact: true }).click();
      await expect(dialog).toBeHidden();
      const vars = await node.call<{ variables: Array<{ key: string; value: string | null }> }>(
        "GET",
        `/api/units/${server?.id ?? ""}/variables`,
      );
      expect(vars.variables.find((each) => each.key === "SLOTS")?.value).toBe("12");
    } finally {
      await page.goto("about:blank");
      await dropCreatedServer(node, name, `${name}_data`);
      await node.call("DELETE", `/api/recipes/${recipe.id}`);
      await node.call("DELETE", `/api/orgs/${node.org}/port-ranges/${range.id}`);
    }
  },
);

test(
  "creates and withdraws a Viewer invite for one server",
  { tag: "@phone" },
  async ({ page, node }) => {
    await page.goto(`${node.paperPath}/access`);
    const main = page.getByRole("main");
    await main.getByRole("button", { name: "Invite", exact: true }).click();
    const form = page.getByRole("dialog", { name: "Create invite link" });
    await expect(form.getByLabel("Role", { exact: true })).toContainText("Viewer");
    await form.getByText("Permissions", { exact: true }).click();
    await expect(
      form.getByRole("treeitem", { name: "View and download files and backups", exact: true }),
    ).toBeVisible();
    const response = page.waitForResponse(
      (res) => pathOf(res.url()) === "/api/invites" && res.request().method() === "POST",
    );
    await form.getByRole("button", { name: "Create invite link", exact: true }).click();
    const { invite }: Schemas["InviteCreated"] = await (await response).json();
    expect(invite.scope).toBe(`unit:${node.paper}`);
    await page
      .getByRole("dialog", { name: "Invite link created" })
      .getByRole("button", { name: "Done" })
      .click();
    const pending = main.getByRole("list", { name: "Pending server invites" });
    const link = pending
      .getByRole("listitem")
      .filter({ hasText: /Viewer\s*on\s*paper/u })
      .first();
    await expect(link).toContainText("Created by you");
    const revoke = link.getByRole("button", { name: "Revoke the Viewer invite" });
    await revoke.click();
    const confirm = page.getByRole("alertdialog", { name: "Revoke invite?" });
    await confirm.getByRole("button", { name: "Cancel" }).click();
    await expect(link).toBeVisible();
    await revoke.click();
    await confirm.getByRole("button", { name: "Revoke link" }).click();
    await expect(link).toBeHidden();
    await expect
      .poll(async () => {
        const { invites } = await node.call<Schemas["InviteList"]>(
          "GET",
          `/api/orgs/${node.org}/invites`,
        );
        return invites.find(({ id }) => id === invite.id)?.state;
      })
      .toBe("withdrawn");
  },
);

test("lands a friend invited to one server on that server", async ({ page, node }) => {
  await page.context().clearCookies();
  const roles = await node.call<{ roles: Array<{ id: string; name: string }> }>(
    "GET",
    `/api/orgs/${node.org}/roles`,
  );
  const roleId = roles.roles.find((each) => each.name === "Operator")?.id ?? "";
  const invite = await node.call<{ code: string }>("POST", "/api/invites", {
    scope: `unit:${node.paper}`,
    roleId,
  });
  const password = "friend-password-123";
  await page.goto(`/invite?code=${encodeURIComponent(invite.code)}`);
  await page.getByLabel("Username").fill(`friend-${Date.now().toString(36)}`);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByLabel("Confirm password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Create account and join", exact: true }).click();
  await expect(page).toHaveURL(`/servers/${IdSuffix.linkCodeOf(node.paper)}`);
  await expect(page.getByRole("heading", { name: "paper", level: 1 })).toBeVisible();
});

/**
 * A Cloudflare integration for `zone`. The fake node's in-memory Cloudflare
 * (`gateway/FakeCloudflareDns.ts`) knows every zone and admits every token.
 */
const cloudflareFor = (node: WorkerNode, zone: string) =>
  node.call<{ id: string }>("POST", `/api/orgs/${node.org}/integrations`, {
    name: `Smoke ${zone}`,
    kind: "cloudflare",
    address: zone,
    credential: "smoke-token",
  });

/** Removes an integration once alloco has deleted the records it kept through it. */
const dropIntegration = async (node: WorkerNode, id: string) => {
  await expect
    .poll(() => node.status("DELETE", `/api/orgs/${node.org}/integrations/${id}`), {
      timeout: 20_000,
    })
    .toBe(204);
};

test("claims a domain whose DNS records Alloco keeps at Cloudflare @phone", async ({
  page,
  node,
}) => {
  const zone = `smoke-${Date.now().toString(36)}.test`;
  const hostname = `${"website".repeat(8)}.${zone}`;
  const integration = await cloudflareFor(node, zone);
  try {
    await page.goto(`${node.mapPath}/network`);
    const port = page.getByRole("row").filter({
      has: page.getByRole("button", { name: "Actions for 8080/tcp" }),
    });
    const privateLabel = port.getByRole("button", { name: "Private", exact: true });
    await privateLabel.tap();
    const hint = page.getByText(/Use the internal address to connect/u);
    await expect(hint).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(hint).toBeHidden();
    await page.getByRole("button", { name: "Claim domain", exact: true }).click();
    await expect(page.getByRole("dialog").getByLabel("Port", { exact: true })).toContainText(
      "8080/tcp (HTTP)",
    );
    await page.getByLabel("Hostname", { exact: true }).fill(hostname);
    await page.getByLabel("Cloudflare integration", { exact: true }).click();
    await page.getByRole("option", { name: `Smoke ${zone} (${zone})` }).click();
    await page.locator("label").filter({ hasText: "Create the DNS records for me" }).click();
    await expect(
      page.locator("label").filter({ hasText: "Proxy through Cloudflare (orange cloud)" }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Claim", exact: true }).click();
    const row = page.getByRole("row").filter({
      has: page.getByRole("button", { name: `Actions for ${hostname}` }),
    });
    await expect(row).toContainText("Synced", { timeout: 20_000 });
    // The port's only domain reads in place, not behind a menu of one.
    await expect(
      port.getByRole("button", { name: `Copy ${hostname}, public domain` }),
    ).toBeVisible();
    await expect(port.getByRole("button", { name: /^\d+ (?:domains?|addresses)$/u })).toHaveCount(
      0,
    );
    await expect(privateLabel).toHaveCount(0);
    await expect(port.getByText("Public", { exact: true })).toHaveCount(0);
    await expect(row.getByRole("button", { name: /Copy map:8080,/u })).toBeVisible();
    const details = row.getByRole("button", { name: `Details for ${hostname}` });
    const copy = row.getByRole("button", { name: `Copy ${hostname}, public domain` });
    const actions = row.getByRole("button", { name: `Actions for ${hostname}` });
    await expectCompactTarget(actions);
    const gap =
      (await actions.evaluate((el) => el.getBoundingClientRect().left)) -
      (await details.evaluate((el) => el.getBoundingClientRect().right));
    expect(gap).toBeGreaterThanOrEqual(4);
    const copyBox = await copy.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return { right: rect.right, bottom: rect.bottom };
    });
    const detailsBox = await details.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return { left: rect.left, top: rect.top };
    });
    expect(
      Math.max(detailsBox.left - copyBox.right, detailsBox.top - copyBox.bottom),
    ).toBeGreaterThan(0);
    const original = page.viewportSize();
    if (!original) throw new Error("Missing viewport");
    for (const width of [768, 930]) {
      await page.setViewportSize({ width, height: 900 });
      await expect
        .poll(() =>
          actions.evaluate((button) => {
            const destination = button.closest("tr")?.cells[1]?.firstElementChild;
            if (!destination) throw new Error("Missing domain destination");
            const target = button.getBoundingClientRect();
            const box = destination.getBoundingClientRect();
            return Math.max(target.left - box.right, target.top - box.bottom);
          }),
        )
        .toBeGreaterThanOrEqual(4);
    }
    await page.setViewportSize(original);
    await details.scrollIntoViewIfNeeded();
    await expect(details).toBeInViewport();
    await expect(details).toHaveAttribute("aria-expanded", "false");
    await details.click();
    await expect(page.getByRole("button", { name: "Check again" })).toBeVisible();
    await details.click();
    await expect(page.getByRole("button", { name: "Check again" })).toBeHidden();
  } finally {
    await page.goto("about:blank");
    const claimed = await node.call<{ domains: Array<{ id: string; hostname: string }> }>(
      "GET",
      `/api/units/${node.map}/domains`,
    );
    for (const domain of claimed.domains.filter((each) => each.hostname === hostname)) {
      await node.call("DELETE", `/api/units/${node.map}/domains/${domain.id}`);
    }
    await dropIntegration(node, integration.id);
  }
});

test("makes a direct game domain primary alongside an HTTP domain @mobile", async ({
  page,
  node,
}) => {
  const { units } = await node.call<Schemas["UnitList"]>(
    "GET",
    `/api/projects/${node.project}/units`,
  );
  const game = units.find((unit) => unit.name === "lobby");
  if (!game) throw new Error("Missing lobby");
  const unit = `/api/units/${game.id}`;
  const base = `${node.orgPath}/servers/${game.id}`;
  const { ports } = await node.call<Schemas["PortList"]>("GET", `${unit}/ports`);
  const udp = ports.find((port) => port.protocol === "udp");
  if (!udp) throw new Error("Missing UDP port");
  const zone = "game.example.org";
  const integration = await cloudflareFor(node, zone);
  const hostname = `play.${zone}`;
  try {
    const web = await node.call<{ id: string }>("POST", `${unit}/ports`, {
      containerPort: 8182,
      protocol: "tcp",
      http: true,
    });
    try {
      await node.call("POST", `${unit}/domains`, { portId: web.id, hostname: "map.example.org" });
      await node.call("POST", `${unit}/domains`, {
        portId: udp.id,
        hostname,
        dnsIntegrationId: integration.id,
      });
      await page.goto(`${base}/network`);
      await page.getByRole("button", { name: `Actions for ${hostname}` }).click();
      await expect(page.getByText(/Managed files that need it/u)).toBeVisible();
      await page.getByRole("menuitem", { name: "Make primary" }).click();
      await expect(
        page.getByRole("row").filter({ hasText: hostname }).getByText("Primary", { exact: true }),
      ).toBeVisible();
      await page.goto(`${base}/variables`);
      await expect(
        page.getByRole("row", { name: /ALLOCO_DOMAIN/u }).getByText(hostname, { exact: true }),
      ).toBeVisible();
      await expect(page.getByText(/The primary domain connects directly/u)).toBeVisible();
    } finally {
      await page.goto("about:blank");
      const { domains } = await node.call<Schemas["DomainList"]>("GET", `${unit}/domains`);
      for (const domain of domains.filter((each) => each.hostname === hostname))
        await node.call("DELETE", `${unit}/domains/${domain.id}`);
      await node.call("DELETE", `${unit}/ports/${web.id}`);
    }
  } finally {
    await dropIntegration(node, integration.id);
  }
});

test("reports a refused primary domain change and lets the user retry @mobile", async ({
  page,
  node,
  refusals,
}) => {
  const unit = `/api/units/${node.paper}`;
  const port = await node.call<{ id: string }>("POST", `${unit}/ports`, {
    containerPort: 8182,
    protocol: "tcp",
    http: true,
  });
  try {
    const hostname = "chosen.example.org";
    for (const name of ["original.example.org", hostname]) {
      await node.call("POST", `${unit}/domains`, { portId: port.id, hostname: name });
    }
    const { domains } = await node.call<Schemas["DomainList"]>("GET", `${unit}/domains`);
    const chosen = domains.find((domain) => domain.hostname === hostname);
    if (!chosen) throw new Error("Missing test domain");
    const path = `${unit}/domains/${chosen.id}`;
    await page.goto(`${node.paperPath}/network`);
    const choose = async () => {
      await page.getByRole("button", { name: `Actions for ${hostname}` }).click();
      await page.getByRole("menuitem", { name: "Make primary" }).click();
    };
    refusals.push({ method: "PATCH", path, status: 409 });
    await page.route(
      `**${path}`,
      (route) =>
        route.fulfill({
          status: 409,
          json: {
            type: "https://alloco.dev/problems/conflict",
            status: 409,
            title: "Request conflicts with the current state",
            code: "stale_revision",
            detail: "The domain changed.",
          },
        }),
      { times: 1 },
    );
    await choose();
    await expect(
      page.getByText(/This resource changed since you loaded it\./u).first(),
    ).toBeVisible();
    await choose();
    await expect(page.getByText("Primary domain changed", { exact: true }).first()).toBeVisible();
    await expect(
      page.getByRole("row").filter({ hasText: hostname }).getByText("Primary", { exact: true }),
    ).toBeVisible();
  } finally {
    await page.goto("about:blank");
    await node.call("DELETE", `${unit}/ports/${port.id}`);
  }
});

test("confirms the domains released when removing a port", async ({ page, node, refusals }) => {
  const unit = `/api/units/${node.paper}`;
  const port = await node.call<{ id: string }>("POST", `${unit}/ports`, {
    containerPort: 8181,
    protocol: "tcp",
    http: true,
  });
  const path = `${unit}/ports/${port.id}`;
  const hostname = "port-removal.example.org";
  const sent: string[] = [];
  page.on("request", (req) => {
    if (req.method() === "DELETE" && pathOf(req.url()) === path) sent.push(req.url());
  });
  try {
    await node.call("POST", `${unit}/domains`, { portId: port.id, hostname });
    await page.goto(`${node.paperPath}/network`);
    const actions = page.getByRole("button", { name: "Actions for 8181/tcp" });
    const ask = async () => {
      await actions.click();
      await page.getByRole("menuitem", { name: "Remove port…" }).click();
    };
    const dialog = page.getByRole("alertdialog", { name: /Remove port 8181/u });
    await ask();
    await expect(dialog).toContainText(hostname);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toBeHidden();
    expect(sent).toHaveLength(0);
    // A previous list of domains cannot stand in for a failed check.
    refusals.push({ method: "GET", path: `${unit}/domains`, status: 403 });
    const domainsRead = `**${unit}/domains`;
    await page.route(domainsRead, (route) =>
      route.fulfill({ status: 403, json: { title: "Access denied" } }),
    );
    await ask();
    const confirm = dialog.getByRole("button", { name: "Remove port" });
    await expect(dialog.getByRole("alert")).toContainText("Could not check the port");
    await expect(confirm).toBeDisabled();
    await page.unroute(domainsRead);
    await dialog.getByRole("button", { name: "Try again" }).click();
    await expect(dialog).toContainText(hostname);
    await confirm.click();
    await expect(dialog).toBeHidden();
    await expect(actions).toHaveCount(0);
    expect(sent).toHaveLength(1);
    const { domains } = await node.call<Schemas["DomainList"]>("GET", `${unit}/domains`);
    expect(domains.some((domain) => domain.hostname === hostname)).toBe(false);
  } finally {
    await page.goto("about:blank");
    const { ports } = await node.call<Schemas["PortList"]>("GET", `${unit}/ports`);
    if (ports.some((each) => each.id === port.id)) await node.call("DELETE", path);
  }
});

test("keeps the next build argument's secret masked, and focus in the list, as rows go", async ({
  page,
  node,
}) => {
  await page.goto(`${node.projectPath}/builds`);
  await page.getByRole("button", { name: "New build", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "New build" });
  await dialog.getByRole("button", { name: /^Advanced/u }).click();
  const add = dialog.getByRole("button", { name: "Add argument", exact: true });
  for (const [name, value] of [
    ["FIRST", "one"],
    ["SECOND", "two"],
    ["THIRD", "three"],
    ["FOURTH", "four"],
  ] as const) {
    await add.click();
    // Add argument puts focus on the new row's name.
    await expect(dialog.getByLabel("Name of argument", { exact: true })).toBeFocused();
    await page.keyboard.type(name);
    await dialog
      .getByRole("listitem")
      .filter({ has: page.getByLabel(`Name of ${name}`) })
      .getByText("Secret")
      .click();
    await dialog.getByLabel(`Value of ${name}`, { exact: true }).fill(value);
  }
  await dialog.getByRole("button", { name: "Show FIRST", exact: true }).click();
  await expect(dialog.getByLabel("Value of FIRST", { exact: true })).toHaveAttribute(
    "type",
    "text",
  );
  await dialog.getByRole("button", { name: "Remove FIRST", exact: true }).click();
  // The revealed input went with its row: the next secret stays masked.
  await expect(dialog.getByLabel("Value of SECOND", { exact: true })).toHaveAttribute(
    "type",
    "password",
  );
  await expect(dialog.getByRole("button", { name: "Remove SECOND", exact: true })).toBeFocused();
  // A middle row hands focus to the row after it, the last row to the row before it.
  await dialog.getByRole("button", { name: "Remove THIRD", exact: true }).click();
  await expect(dialog.getByRole("button", { name: "Remove FOURTH", exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog.getByRole("button", { name: "Remove SECOND", exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog.getByRole("listitem")).toHaveCount(0);
  await expect(add).toBeFocused();
});

test("opens the new build log and searches its output", async ({ page, node }) => {
  const repo = `acme/log-${Date.now().toString(36)}`;
  await page.route("**/api/builds/*/log*", (route) =>
    route.fulfill({
      json: {
        entries: [
          { seq: 1, text: "Resolve base image" },
          { seq: 2, text: "Base \u001b[33mimage\u001b[0m loaded" },
        ],
        next: 2,
        epoch: "test",
        reset: false,
        done: true,
      },
    }),
  );
  await page.goto(`${node.projectPath}/builds`);
  await page.getByRole("button", { name: "New build", exact: true }).click();
  const form = page.getByRole("dialog", { name: "New build" });
  await form.getByLabel(/^(?:public )?repository$/iu).fill(`https://github.com/${repo}`);
  await form.getByRole("button", { name: "Start build" }).click();
  const sheet = page.getByRole("dialog", { name: repo });
  const output = sheet.getByRole("log", { name: "Build output" });
  await expect(output).toContainText("Base image loaded");
  await expect(sheet.and(page.locator(":focus-within"))).toHaveCount(1);
  await sheet.getByRole("button", { name: "Find in logs" }).click();
  await sheet.getByRole("textbox", { name: "Find in logs" }).fill("base image");
  await expect(sheet.getByRole("search")).toContainText("2 / 2");
  await expect(output.locator("mark[aria-current]")).toHaveCount(1);
  await sheet.getByRole("button", { name: "Previous match" }).click();
  await expect(sheet.getByRole("search")).toContainText("1 / 2");
  await page.keyboard.press("Escape");
  await expect(output).toBeVisible();
  await expect(sheet.getByRole("search")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0);
  await expect(page.getByRole("button", { name: "New build", exact: true })).toBeFocused();
  const row = page.getByRole("button", { name: new RegExp(`View log for .*${repo}`, "u") });
  await row.press("Enter");
  await expect(sheet).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0);
  await expect(row).toBeFocused();
});

const runningBuild = (projectId: string): Schemas["Build"] & { repository: string } => ({
  id: "bld_01j0qp00000000000000000001",
  projectId,
  repository: "https://github.com/acme/demo",
  ref: "main",
  context: ".",
  dockerfile: "Dockerfile",
  dockerfileContent: null,
  args: {},
  commit: null,
  integrationId: null,
  imageId: null,
  imageBytes: null,
  imageAvailable: false,
  state: "running",
  error: null,
  operationId: "op_01j0qp00000000000000000001",
  actor: "system",
  createdAt: new Date().toISOString(),
  finishedAt: null,
});

/** Answers a project's build list as the node does: newest first, paged, `deployable` filtered. */
const buildPage = <
  B extends { readonly id: string; readonly state: string; readonly imageAvailable: boolean },
>(
  all: ReadonlyArray<B>,
  url: URL,
) => {
  const usable =
    url.searchParams.get("deployable") === "true"
      ? all.filter((build) => build.state === "succeeded" && build.imageAvailable)
      : all;
  const before = url.searchParams.get("before");
  const limit = Number(url.searchParams.get("limit") ?? 50);
  const from = before === null ? 0 : usable.findIndex((build) => build.id === before) + 1;
  const builds = usable.slice(from, from + limit);
  const nextBefore = from + limit < usable.length ? (builds.at(-1)?.id ?? null) : null;
  return { cursor: "1:1", builds, nextBefore };
};

const buildsOf = (project: string) => (url: URL) =>
  url.pathname === `/api/projects/${project}/builds`;

test("selects a Git repository and uses only its finished build in the wizard @phone", async ({
  page,
  node,
}) => {
  const build = {
    ...runningBuild(node.project),
    ref: "develop",
    context: "service",
    dockerfile: "app.Dockerfile",
  };
  const old = {
    ...build,
    id: "bld_01j0qp00000000000000000002",
    state: "failed",
    error: "Build failed",
  };
  let submitted = false;
  await page.route(buildsOf(node.project), (route) => {
    if (route.request().method() === "POST") {
      expect(route.request().postDataJSON()).toMatchObject({
        repository: build.repository,
        ref: "develop",
        context: "service",
        dockerfile: "app.Dockerfile",
      });
      submitted = true;
      return route.fulfill({
        status: 202,
        json: { buildId: build.id, operationId: build.operationId },
      });
    }
    const url = new URL(route.request().url());
    return route.fulfill({ json: buildPage(submitted ? [build, old] : [old], url) });
  });
  await page.route(`**/api/builds/${build.id}`, (route) =>
    route.fulfill({ json: { cursor: "1:1", build } }),
  );
  await page.goto(`${node.projectPath}/new`);
  const main = page.getByRole("main");
  const action = (name: string) => main.getByRole("button", { name, exact: true });
  await action("Git repository").click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(
    main.getByRole("navigation", { name: "Steps" }).locator('[aria-current="step"]'),
  ).toContainText("Git");
  await expect(action("Start build")).toBeDisabled();
  await action("Recent repositories").click();
  await page.getByRole("menuitem", { name: /acme\/demo/u }).click();
  await expect(main.getByLabel("Public repository", { exact: true })).toHaveValue(build.repository);
  await expect(main.getByLabel("Branch, tag, or commit")).toHaveValue("develop");
  await action("Back").click();
  await action("Git repository").click();
  await expect(main.getByLabel("Public repository", { exact: true })).toHaveValue(build.repository);
  await action("Start build").click();
  await expect(main.getByText("Building", { exact: true })).toBeVisible();
  await expect(action("Use build")).toHaveCount(0);
  await expect(action("Edit build")).toBeEnabled();
  Object.assign(build, {
    state: "succeeded",
    imageAvailable: true,
    finishedAt: new Date().toISOString(),
  });
  await action("Use build").click();
  await expect(main.getByRole("heading", { level: 2, name: "Basics" })).toBeFocused();
  await expect(main.getByLabel("Name", { exact: true })).toHaveValue("demo");
  await expect(main.getByLabel("Image", { exact: true })).toHaveCount(0);
  await action("Back").click();
  await action("Edit build").click();
  await expect(main.getByLabel("Branch, tag, or commit")).toHaveValue("develop");
});

test("rechecks a saved Git build before opening the new server form", async ({ page, node }) => {
  const build: Schemas["Build"] = {
    ...runningBuild(node.project),
    state: "succeeded",
    imageAvailable: true,
    commit: "a1b2c3d".padEnd(40, "0"),
    finishedAt: new Date().toISOString(),
  };
  await page.route(buildsOf(node.project), (route) =>
    route.fulfill({ json: buildPage([build], new URL(route.request().url())) }),
  );
  // A saved draft's build is checked by its own ID, not by a list it may have fallen out of.
  const path = `**/api/builds/${build.id}`;
  await page.route(path, (route) => route.fulfill({ json: { cursor: "1:1", build } }));
  await page.goto(`${node.projectPath}/new`);
  const main = page.getByRole("main");
  await main.getByRole("button", { name: /acme\/demo/u }).click();
  const name = main.getByLabel("Name", { exact: true });
  await expect(name).toHaveValue("demo");
  const ready = Promise.withResolvers<void>();
  const gone = { ...build, imageAvailable: false };
  await page.route(buildsOf(node.project), async (route) => {
    await ready.promise;
    await route.fulfill({ json: buildPage([gone], new URL(route.request().url())) });
  });
  await page.route(path, async (route) => {
    await ready.promise;
    await route.fulfill({ json: { cursor: "1:2", build: gone } });
  });
  await page.reload();
  await expect(main.getByText("Loading source…")).toBeVisible();
  const unavailable = main.getByText(/This build is unavailable/u);
  await expect(unavailable).toHaveCount(0);
  ready.resolve();
  await expect(unavailable).toBeVisible();
  await main.getByRole("button", { name: /^Grafana/u }).click();
  await expect(main.getByText("Step 2 of 3")).toBeVisible();
  await expect(name).toHaveValue("");
});

test("checks a saved draft's build by its own ID, and tells a refusal from a failure", async ({
  page,
  node,
  refusals,
}) => {
  const build: Schemas["Build"] = {
    ...runningBuild(node.project),
    state: "succeeded",
    imageAvailable: true,
    commit: "a1b2c3d".padEnd(40, "0"),
    finishedAt: new Date().toISOString(),
  };
  let listed = [build];
  let answer = (route: Route) => route.fulfill({ json: { cursor: "1:1", build } });
  // Which lists answered since `answered` was last reset: the newest page, the usable ones.
  let answered = new Set<string>();
  await page.route(buildsOf(node.project), async (route) => {
    const url = new URL(route.request().url());
    await route.fulfill({ json: buildPage(listed, url) });
    answered.add(url.searchParams.get("deployable") ?? "newest");
  });
  await page.route(`**/api/builds/${build.id}`, (route) => answer(route));
  const problem = (route: Route, status: number) =>
    route.fulfill({
      status,
      contentType: "application/problem+json",
      body: JSON.stringify({ title: status === 404 ? "Not found" : "Unavailable", status }),
    });
  const path = `/api/builds/${build.id}`;
  for (const status of [503, 429, 404]) refusals.push({ method: "GET", path, status });
  await page.goto(`${node.projectPath}/new`);
  const main = page.getByRole("main");
  await main.getByRole("button", { name: /acme\/demo/u }).click();
  await expect(main.getByLabel("Name", { exact: true })).toHaveValue("demo");
  // No list holds it any more: only its own read can say, and it now names another project.
  listed = [];
  const ready = Promise.withResolvers<void>();
  answer = async (route) => {
    await ready.promise;
    await route.fulfill({
      json: { cursor: "1:2", build: { ...build, projectId: "prj_e1sewhere" } },
    });
  };
  answered = new Set();
  await page.reload();
  // Both lists have answered; the build's own read has not: the form waits for it.
  await expect.poll(() => answered.size).toBe(2);
  await page.evaluate(() => new Promise((done) => setTimeout(done, 100)));
  await expect(main.getByText("Loading source…")).toBeVisible();
  await expect(main.getByLabel("Name", { exact: true })).toHaveCount(0);
  const unavailable = main.getByText(/This build is unavailable/u);
  await expect(unavailable).toHaveCount(0);
  ready.resolve();
  await expect(unavailable).toBeVisible();
  // A node that cannot answer has not refused it: say so, and let the person try again.
  answer = (route) => problem(route, 503);
  await page.reload();
  const failed = main.getByText("Could not check the selected build");
  await expect(failed).toBeVisible({ timeout: 15_000 });
  await expect(unavailable).toHaveCount(0);
  answer = (route) => route.fulfill({ json: { cursor: "1:3", build } });
  await main.getByRole("button", { name: "Try again" }).click();
  await expect(main.getByLabel("Name", { exact: true })).toHaveValue("demo");
  // Asked too often, the node said nothing of the build either.
  answer = (route) => problem(route, 429);
  await page.reload();
  await expect(failed).toBeVisible();
  await expect(unavailable).toHaveCount(0);
  answer = (route) => route.fulfill({ json: { cursor: "1:4", build } });
  await main.getByRole("button", { name: "Try again" }).click();
  await expect(main.getByLabel("Name", { exact: true })).toHaveValue("demo");
  // A refusal is one, even over an answer already held: the build is gone or not this person's.
  answer = (route) => problem(route, 404);
  await node.call("POST", `/api/projects/${node.project}/builds`, {
    repository: "https://github.com/acme/other",
    ref: "main",
  });
  await expect(unavailable).toBeVisible();
  await expect(main.getByLabel("Name", { exact: true })).toHaveCount(0);
  await page.reload();
  await expect(unavailable).toBeVisible();
});

test("deploys an older build from its log, however many builds came since", async ({
  page,
  node,
  refusals,
}) => {
  const at = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  const id = (n: number) => `bld_01j0qp${String(n).padStart(20, "0")}`;
  // A server runs one image, so every build of it stays usable: 105 of them, the oldest on the
  // picker's third page, then 50 failures.
  const usable = Array.from({ length: 105 }, (_, index): Schemas["Build"] => ({
    ...runningBuild(node.project),
    id: id(1000 - index),
    ref: index === 104 ? "first-release" : `release-${105 - index}`,
    state: "succeeded",
    imageAvailable: true,
    commit: "a1b2c3d".padEnd(40, "0"),
    createdAt: at(100 + index),
    finishedAt: at(100 + index),
  }));
  const oldest = usable[104];
  if (oldest === undefined) throw new Error("no build");
  const failed = Array.from({ length: 50 }, (_, index) => ({
    ...oldest,
    id: id(2000 - index),
    ref: `broken-${index}`,
    state: "failed" as const,
    imageAvailable: false,
    error: "Build failed",
    createdAt: at(index),
    finishedAt: at(index),
  }));
  const all = [...failed, ...usable];
  let failPages = false;
  await page.route(buildsOf(node.project), (route) => {
    const url = new URL(route.request().url());
    return failPages && url.searchParams.has("before")
      ? route.fulfill({
          status: 503,
          contentType: "application/problem+json",
          body: JSON.stringify({ title: "Unavailable", status: 503 }),
        })
      : route.fulfill({ json: buildPage(all, url) });
  });
  await page.route(`**/api/builds/${oldest.id}`, (route) =>
    route.fulfill({ json: { cursor: "1:1", build: oldest } }),
  );
  await page.route("**/api/builds/*/log*", (route) =>
    route.fulfill({ json: { entries: [], next: 0, epoch: "test", reset: false, done: true } }),
  );
  await page.goto(`${node.projectPath}/builds`);
  const rows = page.getByRole("list", { name: "Build history" }).getByRole("listitem");
  for (let count = 50; ; count = Math.min(count + 25, all.length)) {
    await page.getByRole("button", { name: "Load more" }).click();
    await expect(rows).toHaveCount(count);
    if (count === all.length) break;
  }
  await page.getByRole("button", { name: /View log for .*first-release/u }).click();
  await page.getByRole("dialog").getByRole("button", { name: "New server" }).click();
  // Neither first page of builds holds it: the draft is checked by its own ID.
  const main = page.getByRole("main");
  await expect(main.getByLabel("Name", { exact: true })).toHaveValue("demo");
  await expect(main.getByText(/This build is unavailable/u)).toHaveCount(0);
  // The picker finds it too, once it loads past the usable builds it holds.
  await main.getByRole("button", { name: "Back", exact: true }).click();
  await expect(main.getByRole("button", { name: "Show 50 loaded" })).toBeVisible();
  await expect(main.getByRole("button", { name: /^Show all/u })).toHaveCount(0);
  await main.getByRole("textbox", { name: "Find a source" }).fill("first-release");
  await expect(main.getByText("No matching sources")).toHaveCount(0);
  await expect(main.getByText("None of the builds loaded so far match.")).toBeVisible();
  // A page that does not come says so, beside a way to ask again.
  failPages = true;
  refusals.push({ method: "GET", path: `/api/projects/${node.project}/builds`, status: 503 });
  await main.getByRole("button", { name: "Load older builds" }).click();
  const lost = main.getByText("Could not load older builds");
  await expect(lost).toBeVisible({ timeout: 15_000 });
  failPages = false;
  await main.getByRole("button", { name: "Try again" }).click();
  await expect(lost).toHaveCount(0);
  const choice = main.getByRole("button", { name: /acme\/demo.*first-release/u });
  await expect(async () => {
    if ((await choice.count()) === 0)
      await main.getByRole("button", { name: "Load older builds" }).click();
    await expect(choice).toHaveCount(1, { timeout: 1_000 });
  }).toPass();
});

test("selects a range of files, downloads it and deletes it @mobile", async ({ page, node }) => {
  const path = `/data/select-${Date.now()}`;
  const names = Array.from({ length: 12 }, (_, index) => `log-${10 + index}.txt`);
  await node.call("POST", `/api/units/${node.paper}/files/mkdir`, { path });
  await node.call("POST", `/api/units/${node.paper}/files/mkdir`, { path: `${path}/plugins` });
  for (const name of [...names, "keep.txt"]) await node.write(`${path}/${name}`, name);
  try {
    await page.goto(`${node.paperPath}/files?path=${encodeURIComponent(path)}`);
    const pickOf = (name: string) => page.getByRole("checkbox", { name: `Select ${name}` });
    const bar = page.getByRole("group", { name: "Selected items" });
    await pickOf("log-10.txt").click();
    await pickOf("log-21.txt").click({ modifiers: ["Shift"] });
    await expect(bar).toContainText("12 selected");
    await expect(pickOf("keep.txt")).not.toBeChecked();

    const downloaded: Array<string> = [];
    page.on("download", (download) => downloaded.push(download.suggestedFilename()));
    // Twice in a row: the second batch must wait for the first one's burst.
    await bar.getByRole("button", { name: "Download selected" }).click();
    await bar.getByRole("button", { name: "Download selected" }).click();
    await expect
      .poll(() => downloaded.toSorted(), { timeout: 20_000 })
      .toEqual(names.flatMap((name) => [name, name]));

    await pickOf("plugins").click();
    await expect(bar.getByRole("button", { name: "Download selected" })).toBeDisabled();
    await checkCompactControls(page);

    const size = page.viewportSize() ?? { width: 1440, height: 900 };
    for (const width of [412, 360, 320]) {
      await page.setViewportSize({ width, height: 640 });
      const last = await boxOf(bar.getByRole("button", { name: "Clear selection" }));
      expect(last.x + last.width).toBeLessThanOrEqual(width);
    }
    await pickOf("log-21.txt").scrollIntoViewIfNeeded();
    await bar.getByRole("button", { name: "Clear selection" }).click();
    await expect(bar).toBeHidden();
    await expect(
      page.locator("tbody").getByRole("checkbox").and(page.locator(":focus")),
    ).toBeInViewport();
    await page.setViewportSize(size);

    await pickOf("plugins").click();
    await pickOf("log-21.txt").click({ modifiers: ["Shift"] });
    await pickOf("keep.txt").setChecked(false);
    await bar.getByRole("button", { name: "Delete selected" }).click();
    const dialog = page.getByRole("alertdialog", { name: "Delete 13 items?" });
    await dialog.getByRole("button", { name: "Delete", exact: true }).click();
    await expect(page.getByText("Deleted 13 items")).toBeVisible({ timeout: 20_000 });
    await expect(bar).toBeHidden();
    await expect(page.locator("tbody").getByRole("checkbox")).toHaveCount(1);
    await expect(pickOf("keep.txt")).toBeVisible();
  } finally {
    await page.goto("about:blank");
    await node.remove(path);
  }
});

/** Every move the page asks for, refused or not. */
const movesOf = (page: Page) => {
  const moves: Array<{ readonly from: string; readonly to: string }> = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/files/rename")) moves.push(request.postDataJSON());
  });
  return moves;
};

test("drags a selection into a folder, through folders and up the path, and undoes it @firefox", async ({
  page,
  node,
}) => {
  const path = `/data/move-${Date.now()}`;
  for (const folder of [path, `${path}/old`, `${path}/old/deep`]) {
    await node.call("POST", `/api/units/${node.paper}/files/mkdir`, { path: folder });
  }
  for (const name of ["a.txt", "b.txt", "c.txt", "d.txt"])
    await node.write(`${path}/${name}`, name);
  const moves = movesOf(page);
  await page.goto(`${node.paperPath}/files?path=${encodeURIComponent(path)}`);
  const row = (name: string) =>
    page
      .getByRole("table")
      .getByRole("row")
      .filter({ has: page.getByRole("button", { name, exact: true }) });
  const crumb = (name: string) =>
    page
      .getByRole("navigation", { name: "Folder path" })
      .getByRole("button", { name, exact: true });
  const shows = (folder: string) =>
    expect(page).toHaveURL((url) => url.searchParams.get("path") === folder);

  // A row outside the selection moves alone; one inside it brings the others.
  await page.getByRole("checkbox", { name: "Select a.txt" }).click();
  await page.getByRole("checkbox", { name: "Select b.txt" }).click();
  await row("c.txt").dragTo(row("old"));
  await expect(page.getByText(`Moved c.txt to ${path}/old`)).toBeVisible();
  await expect(row("c.txt")).toHaveCount(0);
  // The notice leaves the selection's controls alone.
  for (const name of ["Move selected", "Delete selected", "Clear selection"]) {
    await page.getByRole("button", { name }).click({ trial: true, timeout: 1_000 });
  }
  // What landed is out of sight, so its folder glows for it, for a few seconds.
  await expect(row("old")).toHaveAttribute("data-landed", "true");
  await expect(row("old")).not.toHaveAttribute("data-landed", "true");
  await row("a.txt").dragTo(row("old"));
  await expect(page.getByText(`Moved 2 items to ${path}/old`)).toBeVisible();
  expect(moves).toEqual(
    ["c.txt", "a.txt", "b.txt"].map((name) => ({
      from: `${path}/${name}`,
      to: `${path}/old/${name}`,
    })),
  );

  moves.length = 0;
  await page
    .getByRole("dialog")
    .filter({ hasText: "Moved 2 items" })
    .getByText("Undo", { exact: true })
    .click();
  await expect(page.getByText("Moved 2 items back")).toBeVisible();
  for (const name of ["a.txt", "b.txt"]) {
    await expect(row(name)).toHaveAttribute("data-landed", "true");
  }
  await expect(row("d.txt")).not.toHaveAttribute("data-landed", "true");
  await expect(row("old")).not.toHaveAttribute("data-landed", "true", { timeout: 500 });
  expect(moves).toEqual(
    ["a.txt", "b.txt"].map((name) => ({ from: `${path}/old/${name}`, to: `${path}/${name}` })),
  );

  // Held over a folder, it opens, and so does the next one, but only once the pointer goes to it.
  moves.length = 0;
  // Firefox spends the first move on starting the drag.
  const hold = async (target: Locator) => {
    const box = await boxOf(target);
    const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
    await page.mouse.move(x, y);
    await page.mouse.move(x + 1, y);
  };
  const grab = async (name: string) => {
    await row(name).hover();
    await page.mouse.down();
  };
  await grab("d.txt");
  await hold(row("old"));
  await shows(`${path}/old`);
  // It comes up right under the pointer, which has to leave and come back for it.
  await hold(page.getByRole("region", { name: `${path}/old`, exact: true }));
  await hold(row("deep"));
  await shows(`${path}/old/deep`);
  await hold(page.getByRole("region", { name: `${path}/old/deep` }));
  await page.mouse.up();
  // Nothing else moves until this one is done.
  await expect(page.getByText(`Moved d.txt to ${path}/old/deep`)).toBeVisible();
  expect(moves).toEqual([{ from: `${path}/d.txt`, to: `${path}/old/deep/d.txt` }]);

  // Out again through the path. Let go where nothing takes it, the drag ends where it began.
  moves.length = 0;
  await grab("d.txt");
  await hold(crumb("old"));
  await shows(`${path}/old`);
  await page.mouse.move(2, 2);
  await page.mouse.up();
  await page.mouse.move(4, 4);
  await shows(`${path}/old/deep`);
  expect(moves).toEqual([]);

  await crumb(path.slice("/data/".length)).click();
  await row("a.txt").dragTo(crumb("/data"));
  await expect(page.getByText("Moved a.txt to /data", { exact: true })).toBeVisible();
  expect(moves).toEqual([{ from: `${path}/a.txt`, to: "/data/a.txt" }]);
  expect(await node.read("/data/a.txt")).toBe("a.txt");
  await page.goto("about:blank");
  await node.remove("/data/a.txt");
  await node.remove(path);
});

test("moves from a row's menu through the folder picker @mobile", async ({ page, node }) => {
  const path = `/data/pick-${Date.now()}`;
  for (const folder of [path, `${path}/old`]) {
    await node.call("POST", `/api/units/${node.paper}/files/mkdir`, { path: folder });
  }
  await node.write(`${path}/a.txt`, "a");
  const moves = movesOf(page);
  await page.goto(`${node.paperPath}/files?path=${encodeURIComponent(path)}`);
  await page.getByRole("button", { name: "Actions for a.txt" }).click();
  await page.getByRole("menuitem", { name: "Move to…" }).click();
  const dialog = page.getByRole("dialog", { name: "Move a.txt" });
  const here = dialog.getByRole("button", { name: "Move here" });
  await expect(here).toBeDisabled();
  await dialog.getByRole("button", { name: "Parent folder" }).click();
  await expect(here).toBeEnabled();
  await expect(dialog.getByRole("button", { name: "Parent folder" })).toBeDisabled();
  await dialog.getByRole("button", { name: path.slice("/data/".length) }).click();
  await dialog.getByRole("button", { name: "old", exact: true }).click();
  await expect(dialog.getByText("No folders in here.")).toBeVisible();
  await here.click();
  await expect(page.getByText(`Moved a.txt to ${path}/old`)).toBeVisible();
  expect(moves).toEqual([{ from: `${path}/a.txt`, to: `${path}/old/a.txt` }]);
  expect(await node.read(`${path}/old/a.txt`)).toBe("a");
  await page.goto("about:blank");
  await node.remove(path);
});

test("uploads files dropped on a folder in the list or the path", async ({
  page,
  node,
  refusals,
}) => {
  refusals.push({ method: "POST", path: `/api/units/${node.paper}/uploads`, status: 409 });
  const path = `/data/drop-${Date.now()}`;
  for (const folder of [path, `${path}/plugins`]) {
    await node.call("POST", `/api/units/${node.paper}/files/mkdir`, { path: folder });
  }
  await node.write(`${path}/open.txt`, "open");
  await page.goto(`${node.paperPath}/files?path=${encodeURIComponent(path)}`);
  const plugins = page.getByRole("table").getByRole("row").filter({ hasText: "plugins" });
  await expect(plugins).toBeVisible();
  const holding = (name: string) =>
    page.evaluateHandle((each) => {
      const data = new DataTransfer();
      data.items.add(new File([each], each, { type: "text/plain" }));
      return data;
    }, name);
  const drop = async (target: Locator, name: string) => {
    const dataTransfer = await holding(name);
    await target.dispatchEvent("dragover", { dataTransfer });
    await expect(target).toHaveAttribute("data-over", "true");
    await target.dispatchEvent("drop", { dataTransfer });
  };
  await drop(plugins, "listed.jar");
  await expect(page.getByText("File uploaded")).toBeVisible();
  await expect(plugins).toHaveAttribute("data-landed", "true");
  expect(await node.read(`${path}/plugins/listed.jar`)).toBe("listed.jar");

  const parent = page
    .getByRole("navigation", { name: "Folder path" })
    .getByRole("button", { name: "/data", exact: true });
  const above = `above-${Date.now()}.jar`;
  await drop(parent, above);
  await expect.poll(() => node.read(`/data/${above}`).catch(() => null)).toBe(above);
  // Over what is there it still asks first.
  await drop(plugins, "listed.jar");
  await expect(page.getByRole("alertdialog", { name: "Replace listed.jar?" })).toContainText(
    `${path}/plugins/listed.jar`,
  );
  await node.remove(`/data/${above}`);
});

test("compresses a selection beside the running server, and cancels one @mobile", async ({
  page,
  node,
}) => {
  const path = `/data/pack-${Date.now()}`;
  for (const folder of [path, `${path}/logs`]) {
    await node.call("POST", `/api/units/${node.paper}/files/mkdir`, { path: folder });
  }
  await node.write(`${path}/a.txt`, "a");
  const sent: Array<unknown> = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/files/compress")) sent.push(request.postDataJSON());
  });
  await page.goto(`${node.paperPath}/files?path=${encodeURIComponent(path)}`);
  const names = page.locator("tbody");
  const compress = async (name: string) => {
    await page.getByRole("button", { name: "Compress selected" }).click();
    const dialog = page.getByRole("dialog", { name: "Compress 2 items" });
    await dialog.getByRole("textbox", { name: "Archive name" }).fill(name);
    await dialog.getByRole("button", { name: "Compress", exact: true }).click();
    await expect(dialog).toBeHidden();
  };
  await page.getByRole("checkbox", { name: "Select a.txt" }).click();
  await page.getByRole("checkbox", { name: "Select logs" }).click();

  // The fake node takes a while over a name with `.slow.` in it.
  await compress("first.slow");
  await expect(page.getByText("Compressing 2 items into first.slow.zip")).toBeVisible();
  const bar = page.getByRole("progressbar", { name: "Compressing 2 items into first.slow.zip" });
  await expect(bar).toHaveAttribute("aria-valuenow", /^[1-9]\d?$/u);
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.getByText("Cancelled first.slow.zip")).toBeVisible();

  // Cancelled, it holds nothing: the next one starts at once, and goes on while the tab is left.
  await compress("second.slow");
  await tab(page, "Console");
  await expect(names).toBeHidden();
  // A section swaps this place in history, so the folder is a step away, not Back.
  await tab(page, "Files");
  const folder = { name: path.slice("/data/".length), exact: true };
  await page.getByRole("button", folder).or(page.getByRole("link", folder)).first().click();
  // By role, as the text also matches the next screen while it is drawn out of sight.
  await expect(
    page.getByRole("status").filter({ hasText: "Compressing 2 items into second.slow.zip" }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Cancel", exact: true })).toBeVisible();
  await expect(page.getByText("Created second.slow.zip")).toBeVisible({ timeout: 15_000 });
  // As slow as the second and started before it, the first would be here by now.
  await expect(names).not.toContainText("first.slow");
  await expect(
    page
      .getByRole("row")
      .filter({ has: page.getByRole("checkbox", { name: "Select second.slow.zip" }) }),
  ).toHaveAttribute("data-landed", "true");
  const sources = [`${path}/logs`, `${path}/a.txt`];
  expect(sent).toEqual([
    { sources, archive: `${path}/first.slow.zip`, replace: false },
    { sources, archive: `${path}/second.slow.zip`, replace: false },
  ]);
  expect(await node.status("GET", `/api/units/${node.paper}`)).toBe(200);
  await page.goto("about:blank");
  await node.remove(path);
});

/** The screen's scroller. */
const scroller = (page: Page) =>
  page.getByRole("main").locator('[data-slot="scroll-area-viewport"]').first();

test("keeps a server's sections in one place in history, so one Back leaves it @mobile", async ({
  page,
}) => {
  await openHome(page);
  await openPaper(page);
  for (const name of ["Console", "Files", "Backups", "Settings"]) await tab(page, name);
  await page.goBack();
  await expect(page.getByRole("heading", { name: "survival" })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole("heading", { name: "Fake Games" })).toBeVisible();
});

test("goes Up from a server's console to its project, and Back from there to Fleet @phone", async ({
  page,
}) => {
  await openHome(page);
  await openPaper(page);
  await tab(page, "Console");
  await page.getByRole("link", { name: "Back to survival", exact: true }).click();
  await expect(page.getByRole("heading", { name: "survival" })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole("heading", { name: "Fake Games" })).toBeVisible();
});

test("goes Up from a linked file through its folder to the project @phone", async ({
  page,
  node,
}) => {
  const file = encodeURIComponent("/data/logs/latest.log");
  await page.goto(`${node.paperPath}/files?file=${file}`);
  await page.getByRole("link", { name: "Back to /data/logs", exact: true }).click();
  await expect(page.getByRole("button", { name: "latest.log", exact: true })).toBeVisible();
  await page.getByRole("link", { name: "Back to /data", exact: true }).click();
  await expect(page.getByRole("button", { name: "server.properties", exact: true })).toBeVisible();
  await page.getByRole("link", { name: "Back to survival", exact: true }).click();
  await expect(page.getByRole("heading", { name: "survival" })).toBeVisible();
});

test("says so when a short link's server is gone, with a way home @mobile", async ({
  page,
  refusals,
}) => {
  refusals.push({ method: "GET", path: "/api/links/unit/zzzzzz", status: 404 });
  await page.goto("/servers/zzzzzz");
  await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
  await page.getByRole("link", { name: "Go home" }).click();
  await expect(page.getByRole("heading", { name: "Fake Games" })).toBeVisible();
});

for (const status of [403, 404, 500, 503])
  test(`offers a way home when the panel itself fails with ${status} @mobile`, async ({
    page,
    node,
    refusals,
  }) => {
    refusals.push({ method: "GET", path: "/api/me", status });
    await page.route("**/api/me", (route) => route.fulfill({ status, body: "" }));
    await page.goto(node.paperPath);
    await expect(page.getByRole("heading", { name: "The panel did not load" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
    await page.unrouteAll({ behavior: "wait" });
    await page.getByRole("link", { name: "Go home" }).click();
    await expect(page.getByRole("heading", { name: "Fake Games" })).toBeVisible();
  });

test("reloads a page from before an update that moved the API, and only then", async ({
  page,
  node,
  refusals,
}) => {
  refusals.push({ method: "GET", path: "/api/me", status: 404 });
  let loads = 0;
  // The first page is of an older build, which asks where the API no longer is.
  await page.route("**/*", async (route) => {
    if (route.request().resourceType() !== "document") return route.fallback();
    loads += 1;
    if (loads > 1) return route.continue();
    const response = await route.fetch();
    const body = (await response.text()).replace(/(name="alloco-build" content=")[^"]+/u, "$1old");
    return route.fulfill({ response, body });
  });
  await page.route("**/api/me", (route) =>
    loads > 1 ? route.continue() : route.fulfill({ status: 404, body: "" }),
  );
  await page.goto(node.paperPath);
  await expect(page.getByRole("heading", { name: "paper" })).toBeVisible();
  expect(loads).toBe(2);
  // The same failure on a page of the current build does not reload it.
  await page.unroute("**/api/me");
  await page.route("**/api/me", (route) => route.fulfill({ status: 404, body: "" }));
  const asked = page.waitForResponse((response) => new URL(response.url()).pathname === "/");
  await page.reload();
  await asked;
  await expect(page.getByRole("heading", { name: "The panel did not load" })).toBeVisible();
  expect(loads).toBe(3);
});

test("offers a way home from an invite that no longer works @mobile", async ({
  page,
  refusals,
}) => {
  refusals.push({ method: "GET", path: "/api/invites/preview", status: 404 });
  await page.context().clearCookies();
  await page.goto("/invite?code=gone");
  await expect(page.getByText("This invite link no longer works")).toBeVisible();
  await page.getByRole("link", { name: "Go home" }).click();
  await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
});

test("goes Up from a deep link in place, so Back then leaves the panel @phone", async ({
  page,
  node,
}) => {
  await page.goto("about:blank");
  await page.goto(`${node.paperPath}/console`);
  await page.getByRole("link", { name: "Back to survival", exact: true }).click();
  await expect(page.getByRole("heading", { name: "survival" })).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL("about:blank");
});

test("closes a sheet on Back and keeps the page @mobile", async ({ page }) => {
  // Android presses Back through CloseWatcher, which a test cannot do. This is a step through
  // history, as Safari's swipe or a desktop's Back button takes, CloseWatcher or not.
  await openHome(page);
  await openPaper(page);
  const phone = isCompactViewport(page);
  const sheet = page.getByRole("dialog", {
    name: phone ? "Jump to server" : "Search",
    exact: true,
  });
  await (
    phone
      ? page.getByRole("button", { name: "Switch server, paper", exact: true })
      : page.locator("header").getByRole("button", { name: /Search/u })
  ).click();
  await expect(sheet).toBeVisible();
  await page.goBack();
  await expect(sheet).toBeHidden();
  await expect(page.getByRole("heading", { name: "paper" })).toBeVisible();
  // Nothing was added to history: Forward goes nowhere, and Back now leaves.
  await page.goForward();
  await expect(sheet).toBeHidden();
  await page.goBack();
  await expect(page.getByRole("heading", { name: "survival" })).toBeVisible();
});

test("finds Fleet scrolled as it was left, through Up @phone", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 240 });
  await openHome(page);
  const survival = page.getByRole("main").getByRole("link", { name: /^survival\b/u });
  await expect(survival).toBeVisible();
  const top = await scroller(page).evaluate((view) => {
    view.scrollTop = Math.min(80, view.scrollHeight - view.clientHeight);
    return view.scrollTop;
  });
  expect(top).toBeGreaterThan(0);
  await survival.click();
  await expect(page.getByRole("heading", { name: "survival" })).toBeVisible();
  await expect.poll(() => scroller(page).evaluate((view) => view.scrollTop)).toBe(0);
  // Fleet was opened at the root, and Up finds that place too.
  await page.getByRole("link", { name: "Back to Fleet", exact: true }).click();
  await expect
    .poll(async () => Math.abs((await scroller(page).evaluate((view) => view.scrollTop)) - top))
    .toBeLessThanOrEqual(1);
});

test("opens at its top a screen that was left before it loaded @phone", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 240 });
  await openHome(page);
  await expect(page.getByRole("main").getByRole("link", { name: /^survival\b/u })).toBeVisible();
  const held: Array<() => void> = [];
  let holding = true;
  await page.route("**/assets/*.js", async (route) => {
    if (holding) await new Promise<void>((resolve) => held.push(resolve));
    await route.continue();
  });
  const top = () => scroller(page).evaluate((view) => view.scrollTop);
  await scroller(page).evaluate((view) => {
    view.scrollTop = 80;
  });
  await page
    .getByRole("navigation", { name: "Main" })
    .getByRole("link", { name: "Activity" })
    .click();
  await expect(page).toHaveURL(/\/history$/u);
  await page.goBack();
  await expect.poll(top).toBeGreaterThan(0);
  holding = false;
  for (const release of held) release();
  await page.goForward();
  await expect(page.getByRole("heading", { name: "Activity", level: 1 })).toBeVisible();
  expect(await top()).toBe(0);
});

test("asks before Back drops a managed file being written, and stays in step through two quick ones @mobile", async ({
  page,
}) => {
  await openHome(page);
  await openPaper(page);
  await tab(page, "Files");
  const files = page.url();
  await page.getByRole("button", { name: "New", exact: true }).click();
  await page.getByRole("menuitem", { name: /New managed file/u }).click();
  const target = page.getByRole("dialog", { name: "New managed file" }).getByLabel("File path");
  await target.fill("/data/kept.properties");
  const discard = page.getByRole("alertdialog");
  const keep = discard.getByRole("button", { name: "Keep editing" });
  await page.goBack();
  await keep.click();
  await expect(discard).toBeHidden();
  await expect(target).toHaveValue("/data/kept.properties");
  // Both steps are queued before the panel can undo the first.
  await page.evaluate(() => {
    history.back();
    history.back();
  });
  await keep.click();
  await expect(target).toHaveValue("/data/kept.properties");
  await expect(page).toHaveURL(files);
  await expect.poll(() => page.evaluate(() => history.state.idx)).toBe(2);
  await expect(page.getByRole("heading", { name: "paper", includeHidden: true })).toBeAttached();
});

test("asks before leaving the panel with a managed file still being written @mobile", async ({
  page,
  node,
}) => {
  await page.goto("about:blank");
  await page.goto(`${node.paperPath}/files`);
  await page.getByRole("button", { name: "New", exact: true }).click();
  await page.getByRole("menuitem", { name: /New managed file/u }).click();
  const target = page.getByRole("dialog", { name: "New managed file" }).getByLabel("File path");
  await target.click();
  await target.fill("/data/kept.properties");
  const asked = page.waitForEvent("dialog");
  // Dismissed, the browser stays, so this never settles as a navigation.
  await page.evaluate(() => {
    history.back();
  });
  const question = await asked;
  expect(question.type()).toBe("beforeunload");
  await question.dismiss();
  await expect(target).toHaveValue("/data/kept.properties");
  await expect(page).toHaveURL(/\/files$/u);
});

test("closes only the select open over a dialog on Back, keeping what was typed @mobile", async ({
  page,
  node,
}) => {
  await node.write("/data/logs/server.log", "line");
  await openHome(page);
  await openPaper(page);
  await tab(page, "Files");
  await page.getByRole("button", { name: "Actions for logs", exact: true }).click();
  await page.getByRole("menuitem", { name: /Compress/u }).click();
  const dialog = page.getByRole("dialog", { name: "Compress logs" });
  const name = dialog.getByRole("textbox", { name: "Archive name" });
  await name.fill("kept");
  await dialog.getByRole("combobox", { name: "Archive format" }).click();
  await expect(page.getByRole("listbox")).toBeVisible();
  await page.goBack();
  await expect(page.getByRole("listbox")).toBeHidden();
  await expect(name).toHaveValue("kept");
  await page.goBack();
  await expect(dialog).toBeHidden();
  await expect(page).toHaveURL(/\/files/u);
});

test("starts the project at its top when Up takes a scrolled server's place @phone", async ({
  page,
  node,
}) => {
  await page.setViewportSize({ width: 390, height: 420 });
  await page.goto(node.paperPath);
  const top = () => scroller(page).evaluate((view) => view.scrollTop);
  await expect(async () => {
    await scroller(page).evaluate((view) => {
      view.scrollTop = 60;
    });
    expect(await top()).toBe(60);
  }).toPass();
  await page.getByRole("link", { name: "Back to survival", exact: true }).click();
  await expect(page.getByRole("heading", { name: "survival" })).toBeVisible();
  await expect.poll(top).toBe(0);
});

test("says to check the disk when the node cannot read it, on a screen and on a fresh load @mobile", async ({
  page,
  refusals,
}) => {
  const problem = {
    type: "https://alloco.dev/problems/unavailable",
    title: "Service unavailable",
    status: 503,
    service: "disk",
    detail: "from the node",
  };
  const words = page.getByText("Check the disk, then reboot the host.");
  const title = page.getByText("Alloco cannot read its data disk");
  await openHome(page);
  // Projects that did not load yet would say it too.
  await expect(page.getByRole("main").getByRole("link", { name: /^survival\b/u })).toBeVisible();
  await page.route("**/api/**", (route) => {
    const request = route.request();
    refusals.push({ method: request.method(), path: pathOf(request.url()), status: 503 });
    return route.fulfill({
      status: 503,
      contentType: "application/problem+json",
      body: JSON.stringify(problem),
    });
  });
  await page.getByRole("link", { name: "Activity" }).first().click();
  await expect(title).toBeVisible();
  await expect(words).toBeVisible();
  await expect(page.getByText("Could not load activity")).toHaveCount(0);
  await page.reload();
  await expect(title).toBeVisible();
  const box = await boxOf(words);
  expect(box.width, "a line, not a column of letters").toBeGreaterThan(200);
});
