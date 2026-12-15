/**
 * The smoke: a handful of flows a person takes every day, against the real node over fakes, at
 * desktop and phone widths. Any console error, page error, failed request or `5xx` fails the flow.
 */
import * as NodeFSP from "node:fs/promises";

import {
  expect,
  test as base,
  type APIRequestContext,
  type BrowserContextOptions,
  type Page,
} from "@playwright/test";

import type { components } from "../src/api/schema.d.ts";
import { expectCompactTarget } from "./compact.ts";
import { nodeOf } from "./nodes.ts";

const ADMIN = { username: "admin", password: "alloco-fake-admin" };

/** Signed out, the identity probe answers `401`: the only refusal a flow expects. */
const expected = (url: string, status: number) => status === 401 && url.endsWith("/v1/me");

/**
 * A refusal or dropped reply a flow provokes on purpose: method, exact path, and HTTP status
 * (`0` for a dropped network reply, matching `ProblemError` status `0`).
 */
interface Refusal {
  readonly method: string;
  readonly path: string;
  readonly status: number;
}

const pathOf = (url: string) => (URL.canParse(url) ? new URL(url).pathname : url);

/** Signed out: what a browser holds before anyone signs in on it. */
const SIGNED_OUT: BrowserContextOptions["storageState"] = { cookies: [], origins: [] };

const test = base.extend<
  { refusals: Array<Refusal>; problems: Array<string> },
  { session: BrowserContextOptions["storageState"] }
>({
  // oxlint-disable-next-line no-empty-pattern -- Playwright reads a fixture's dependencies from this destructuring; it has none.
  baseURL: async ({}, use, testInfo) => use(nodeOf(testInfo.parallelIndex).url),
  // The admin signs in to the worker's node once; each flow's browser starts signed in.
  session: [
    async ({ playwright }, use, workerInfo) => {
      const url = nodeOf(workerInfo.parallelIndex).url;
      const request = await playwright.request.newContext({ baseURL: url });
      const answer = await request.post("/v1/auth/login", {
        data: ADMIN,
        headers: { origin: url },
      });
      expect(answer.ok(), `${answer.status()} ${await answer.text()}`).toBe(true);
      const state = await request.storageState();
      await request.dispose();
      await use(state);
    },
    { scope: "worker" },
  ],
  storageState: async ({ session }, use) => use(session),
  // oxlint-disable-next-line no-empty-pattern -- Playwright reads a fixture's dependencies from this destructuring; it has none.
  refusals: async ({}, use) => use([]),
  problems: [
    async ({ page, refusals }, use) => {
      const problems: Array<string> = [];
      const meant = (method: string, url: string, status: number) =>
        expected(url, status) ||
        refusals.some(
          (refusal) =>
            refusal.method === method && refusal.path === pathOf(url) && refusal.status === status,
        );
      page.on("console", (message) => {
        // Chromium logs every refused or dropped request with its URL, but not its method:
        // the response and requestfailed listeners below hold it to the method too.
        const url = message.location().url;
        if (message.type() !== "error" || expected(url, 401)) return;
        const logged = (refusal: Refusal) =>
          refusal.path === pathOf(url) &&
          (refusal.status === 0
            ? message.text().includes("ERR_FAILED")
            : message.text().includes(`status of ${refusal.status} `));
        if (refusals.some(logged)) return;
        problems.push(`console: ${message.text()} (${url})`);
      });
      page.on("pageerror", (error) => problems.push(`page: ${error.message}`));
      page.on("requestfailed", (request) => {
        // Leaving a page aborts its live stream and any read still out: that is not a failure.
        const reason = request.failure()?.errorText ?? "";
        if (reason.includes("ERR_ABORTED")) return;
        if (reason.includes("ERR_FAILED") && meant(request.method(), request.url(), 0)) return;
        problems.push(`request: ${request.url()} ${reason}`);
      });
      page.on("response", (response) => {
        const method = response.request().method();
        if (response.status() >= 400 && !meant(method, response.url(), response.status())) {
          problems.push(`response: ${response.status()} ${method} ${response.url()}`);
        }
      });
      await use(problems);
      expect(problems).toEqual([]);
    },
    { auto: true },
  ],
});

/** The organisation's home, where a signed-in admin lands. */
const openHome = async (page: Page) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Fake Games" })).toBeVisible();
};

const compact = (page: Page) => (page.viewportSize()?.width ?? 1440) < 768;

/** Once a screen that slid in has come to rest, so its boxes can be measured. */
const atRest = (page: Page) =>
  page.getByRole("main").evaluate(async (main) => {
    const sliding = main
      .getAnimations({ subtree: true })
      .filter((each) => each.effect?.getTiming().iterations === 1);
    await Promise.allSettled(sliding.map((each) => each.finished));
  });

const openSurvival = async (page: Page) => {
  const main = page.getByRole("main");
  const project = main.getByRole("button", { name: /^survival\b/u });
  if (compact(page)) {
    await expect(project).toBeVisible();
    if ((await project.getAttribute("aria-expanded")) !== "true") await project.click();
    await main.getByRole("link", { name: "Open survival", exact: true }).click();
  } else {
    await main.getByRole("link", { name: "survival", exact: true }).click();
  }
  await expect(page.getByRole("heading", { name: "survival" })).toBeVisible();
  await atRest(page);
};

/** From the organisation's home to the seeded game server, the way a person clicks there. */
const openPaper = async (page: Page) => {
  await openSurvival(page);
  await page.getByRole("link", { name: /paper/u }).first().click();
  await expect(page.getByRole("heading", { name: "paper" })).toBeVisible();
  await atRest(page);
};

/** The seeded file, in the tree or the folder's table: which one shows depends on the width. */
const properties = (page: Page) =>
  page
    .getByRole("treeitem", { name: /server\.properties/u })
    .or(page.getByRole("button", { name: "server.properties", exact: true }))
    .first();

const section = (page: Page, name: string) =>
  compact(page)
    ? page
        .getByRole("navigation", { name: "Server sections" })
        .getByRole("button", { name, exact: true })
    : page.getByRole("tab", { name, exact: true });

const tab = async (page: Page, name: string) => {
  if (compact(page) && !["Overview", "Console", "Logs", "Files"].includes(name)) {
    await page
      .getByRole("navigation", { name: "Server sections" })
      .getByRole("button", { name: /(?:^More|, more sections)$/u })
      .click();
    await page
      .getByRole("list", { name: "More server sections" })
      .getByRole("button", { name, exact: true })
      .click();
    return;
  }
  await section(page, name).click();
};

const signInAt = async (page: Page, path: string) => {
  // Leave the previous screen before clearing cookies so its pending reads can finish or cancel.
  await page.goto("about:blank");
  await page.context().clearCookies();
  await page.goto(path);
  await page.getByLabel("Username").fill(ADMIN.username);
  await page.getByLabel("Password", { exact: true }).fill(ADMIN.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
};

test("signs in and lands on the organisation's home", { tag: "@mobile" }, async ({ page }) => {
  await signInAt(page, "/");
  await expect(page.getByRole("heading", { name: "Fake Games" })).toBeVisible();
  await expect(page.getByText("survival").first()).toBeVisible();
});

test("filters projects and opens a matching server from Home @mobile", async ({ page }) => {
  await openHome(page);
  const main = page.getByRole("main");
  const filter = main.getByRole("textbox", { name: "Filter projects and servers" });
  const project = main
    .getByRole("link", { name: "survival", exact: true })
    .or(main.getByRole("button", { name: /^survival\b/u }));
  await expect(project).toBeVisible();
  await page.keyboard.press("/");
  await expect(filter).toBeFocused();
  await filter.fill("no-matching-project-or-server");
  await expect(main.getByText(/No projects or servers match/u)).toBeVisible();
  await filter.press("Escape");
  await expect(project).toBeVisible();
  await filter.fill("PAPER");
  await expect(main.getByRole("link", { name: /^paper(?:, | )/u })).toBeVisible();
  await filter.press("Enter");
  await expect(page.getByRole("heading", { name: "paper", level: 1 })).toBeVisible();
});

test("keeps the Fleet filter across widths and leaves card view on desktop", async ({ page }) => {
  await openHome(page);
  const main = page.getByRole("main");
  const layout = main.getByRole("group", { name: "Project view" });
  await layout.getByRole("button", { name: "List view" }).click();
  await main.getByRole("button", { name: "Filter by state: All states" }).click();
  await page.getByRole("menuitem", { name: "Running", exact: true }).click();
  const search = main.getByRole("textbox", { name: "Filter projects and servers" });
  await search.fill("paper");
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole("navigation", { name: "Main", exact: true })).toBeVisible();
  await expect(layout).toHaveCount(0);
  await expect(main.getByRole("button", { name: /^(Grid|Card) view$/u })).toHaveCount(0);
  await expect(search).toHaveValue("paper");
  await expect(main.getByRole("button", { name: "Filter by state: Running" })).toBeVisible();
  await expect(main.getByRole("link", { name: /^paper\b/u })).toBeVisible();
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(layout.getByRole("button", { name: "List view" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(main.getByRole("button", { name: "Filter by state: Running" })).toBeVisible();
});

test("keeps Fleet gutters and swaps the project dock for server actions @mobile", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 710 });
  await openHome(page);
  const main = page.getByRole("main");
  const project = main.getByRole("button", { name: /^survival\b/u });
  await expect(project.getByText("CPU", { exact: true })).toBeVisible({ timeout: 12000 });
  const gutters = await project.evaluate((button) => {
    const { left, right } = button.getBoundingClientRect();
    const icon = button.firstElementChild?.getBoundingClientRect();
    const chevron = button.lastElementChild?.getBoundingClientRect();
    return (
      icon &&
      chevron && [left, icon.left, window.innerWidth - chevron.right, window.innerWidth - right]
    );
  });
  expect(gutters).toEqual([0, 16, 16, 0]);
  const dock = page.getByRole("navigation", { name: "Main", exact: true });
  const destinations = dock.getByRole("link");
  await expect(destinations).toHaveText(["Fleet", "Activity"]);
  await expect(destinations.first()).toHaveAttribute("aria-current", "page");
  const jump = dock.getByRole("button", { name: "Jump to server" });
  const last = await destinations.last().boundingBox();
  const search = await jump.boundingBox();
  expect(search?.x).toBeGreaterThan((last?.x ?? 0) + (last?.width ?? 0));
  await openSurvival(page);
  const tabs = main.getByRole("navigation", { name: "Project sections" });
  await atRest(page);
  await expect(tabs).toBeInViewport({ ratio: 1 });
  await expect(tabs.getByRole("button", { name: "Jump to server" })).toBeVisible();
  await expect(tabs.getByRole("button", { name: "Servers" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  const projectBar = await tabs.boundingBox();
  expect(projectBar?.y).toBeGreaterThan((page.viewportSize()?.height ?? 0) * 0.75);
  await tabs.getByRole("button", { name: "More" }).click();
  const extra = main.getByRole("list", { name: "More project sections" });
  await extra.getByRole("button", { name: "Network" }).click();
  await expect(tabs.getByRole("button", { name: "Network, more sections" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  const addresses = main.getByRole("list", { name: "Addresses" });
  await expect(addresses.getByRole("link", { name: "paper", exact: true })).toHaveCount(1);
  await expect(addresses.getByRole("button", { name: /^Copy paper:25565/u })).toBeVisible();
  await page.goBack();
  await expect(extra).toBeVisible();
  await tabs.getByRole("button", { name: "Servers" }).click();
  await main.getByRole("link", { name: "paper", exact: true }).click();
  const serverBar = main.getByRole("navigation", { name: "Server sections" });
  await expect(serverBar).toBeVisible();
  await atRest(page);
  await expect(serverBar).toBeInViewport({ ratio: 1 });
  await expect(tabs).toHaveCount(0);
  const actions = main.getByRole("region", { name: "Server actions" });
  await expect(actions).toBeInViewport({ ratio: 1 });
  await expect(dock).toHaveCount(0);
});

test("keeps a path to Fleet if the project disappears @mobile", async ({ page, refusals }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openHome(page);
  await openSurvival(page);
  await page.route(/\/v1\/projects\/[^/]+$/u, async (route) => {
    refusals.push({ method: "GET", path: pathOf(route.request().url()), status: 404 });
    await route.fulfill({
      status: 404,
      json: { type: "about:blank", title: "Not found", status: 404 },
    });
  });
  await page.reload();
  await expect(page.getByRole("main").getByRole("alert")).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Project sections" })).toHaveCount(0);
  await page
    .getByRole("navigation", { name: "Main", exact: true })
    .getByRole("link", { name: "Fleet" })
    .click();
  await expect(page.getByRole("main").getByRole("button", { name: /^survival\b/u })).toBeVisible();
});

test("filters project servers by state and opens the matching console @mobile", async ({
  page,
}) => {
  await openHome(page);
  await openSurvival(page);
  const servers = page.getByRole("region", { name: "Servers" });
  await servers.getByRole("button", { name: "Filter by state: All states" }).click();
  await page.getByRole("menuitem", { name: "Running", exact: true }).click();
  const field = servers.getByRole("textbox", { name: "Filter by name or status" });
  await field.fill("paper");
  const paper = servers.getByRole("link", { name: "paper", exact: true });
  await expect(paper).toBeVisible();
  await expect(servers.getByRole("link", { name: "map", exact: true })).toHaveCount(0);
  const path = await paper.getAttribute("href");
  const consoleLink = servers.getByRole("link", { name: "Console for paper" });
  await expect(consoleLink).toHaveAttribute("href", path + "/console");
  await consoleLink.click();
  await expect(page.getByRole("heading", { name: "paper", level: 1 })).toBeVisible();
  await expect(page).toHaveURL(/\/console$/u);
});

test("switches server views without losing the filter or sort", async ({ page }) => {
  await openHome(page);
  const main = page.getByRole("main");
  await main.getByRole("link", { name: "survival", exact: true }).click();
  const cards = main.getByRole("button", { name: "Card view" });
  const table = main.getByRole("table", { name: "Servers" });
  const filter = main.getByRole("textbox", { name: "Filter by name or status" });
  const sort = main
    .getByRole("group", { name: "Sort servers" })
    .getByRole("button", { name: /^Memory/u });
  await expect(table).toBeVisible();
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
  const card = servers.locator('[data-slot="card"]');
  const list = servers.getByRole("list");
  for (const width of [820, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const entries = width < 768 ? list : card;
    await expect(entries.getByRole("link", { name: "paper", exact: true })).toBeVisible();
    await expect(servers.getByRole("group", { name: "Server view" })).toBeHidden();
    await expect(table).toHaveCount(0);
    await expect(sort).toHaveAttribute("aria-pressed", "true");
    await expect(filter).toHaveValue("PAPER");
  }
  await filter.fill("no-matching-server");
  await expect(main.getByText(/No servers match/u)).toBeVisible();
  await main.getByRole("button", { name: "Clear filter" }).click();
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
  await expect(card).toHaveCount(0);
  await filter.fill("paper");
  await filter.press("Enter");
  await expect(main.getByRole("heading", { name: "paper", level: 1 })).toBeVisible();
});

test(
  "copies an address on click, keyboard and touch without showing a copy icon or shifting layout",
  { tag: "@mobile" },
  async ({ page }, testInfo) => {
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await openHome(page);
    const main = page.getByRole("main");
    await openSurvival(page);
    if (testInfo.project.use.hasTouch)
      await main.getByRole("button", { name: "Details for paper" }).tap();
    const address = main.getByRole("button", { name: "Copy paper:25565, private to project" });
    await expect(address).toBeVisible();
    await expect(address.locator('[data-slot="copy-icon"]')).toHaveCount(0);
    await expect(address.locator('[data-slot="copy-check"]')).toHaveCount(0);
    await page.evaluate(() => document.fonts.ready);
    const before = await address.boundingBox();
    if (testInfo.project.use.hasTouch) {
      await address.tap();
    } else {
      await address.hover();
      await expect(address.locator('[data-slot="copy-icon"]')).toHaveCount(0);
      expect(await address.boundingBox()).toEqual(before);
      await address.focus();
      await expect(address.locator('[data-slot="copy-icon"]')).toHaveCount(0);
      await address.press("Enter");
      await page.keyboard.press("Tab");
    }
    await expect(address).toHaveAttribute("data-copied", "");
    await expect(address.locator('[data-slot="copy-icon"]')).toHaveCount(0);
    await expect(address.locator('[data-slot="copy-check"]')).toHaveCount(0);
    expect(await address.boundingBox()).toEqual(before);
    if (testInfo.project.use.hasTouch) {
      // A phone's own tap-to-look-up would select it. No engine here does that: check the cause.
      await expect
        .poll(() => page.evaluate(() => navigator.clipboard.readText()))
        .toBe("paper:25565");
      await expect(address.locator("span").first()).toHaveCSS("user-select", "none");
    }
    await expect(address).not.toHaveAttribute("data-copied");
  },
);

test("cuts a long command to one line and shows all of it on hover", async ({ page }) => {
  const java = ["java", "-Xmx2g", "-XX:+ExitOnOutOfMemoryError", "-jar", "paper.jar", "-motd=a b"];
  const cmd = [
    ...java,
    ...Array.from({ length: 20 }, (_, index) => `--add-plugin=plugin-${index}`),
  ];
  await page.route(/\/v1\/(?:projects\/[^/]+\/units|units\/[^/]+)$/u, async (route) => {
    const response = await route.fetch();
    const body: {
      units?: Array<components["schemas"]["Unit"]>;
      unit?: components["schemas"]["Unit"];
    } = await response.json();
    for (const unit of body.unit === undefined ? (body.units ?? []) : [body.unit])
      if (unit.name === "paper" && unit.config?.process) unit.config.process.cmd = cmd;
    await route.fulfill({ response, json: body });
  });
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await openHome(page);
  await openPaper(page);
  await tab(page, "Settings");
  const command = page.getByRole("button", { name: "Copy command" });
  await expect(command).toContainText("java -Xmx2g");
  expect((await command.boundingBox())?.height).toBe(24);
  await command.hover();
  const hint = page.locator("[data-slot=tooltip-content]");
  await expect(hint).toBeVisible();
  expect((await hint.innerText()).trim().split("\n")).toEqual(
    cmd.map((arg) => (arg.includes(" ") ? JSON.stringify(arg) : arg)),
  );
  await command.click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(cmd.join("\n"));
  await page.unrouteAll({ behavior: "wait" });
});

test("keeps a server's settings in place while its addresses and start order load", async ({
  page,
}) => {
  const held = Promise.withResolvers<void>();
  await openHome(page);
  await openPaper(page);
  await tab(page, "Settings");
  await page.route(/\/v1\/units\/[^/]+\/ports$/u, async (route) => {
    const response = await route.fetch();
    const body: { ports: Array<components["schemas"]["UnitPort"]> } = await response.json();
    const [port] = body.ports;
    if (port !== undefined)
      body.ports.push({ ...port, id: `${port.id}2`, containerPort: 9000, hostPort: null });
    await held.promise;
    await route.fulfill({ response, json: body });
  });
  await page.route(/\/v1\/projects\/[^/]+\/units$/u, async (route) => {
    await held.promise;
    await route.continue();
  });
  await page.reload();
  const order = page.locator("dl", { hasText: "Starts before" });
  await expect(order).toContainText("Loading…");
  await atRest(page);
  const places = () =>
    page.evaluate(() =>
      [...document.querySelectorAll("main [role=tablist], main h2")]
        .filter((each) => each.textContent !== "Maintenance")
        .map((each) => `${each.textContent} ${each.getBoundingClientRect().top}`),
    );
  const before = await places();
  expect(before.length).toBeGreaterThan(4);
  held.resolve();
  await expect(page.getByRole("button", { name: "All addresses" })).toBeVisible();
  await expect(order).not.toContainText("Loading…");
  expect(await places()).toEqual(before);
  await page.unrouteAll({ behavior: "wait" });
});

test("keeps long server statuses on one line inside their column", async ({ page }) => {
  const cause = "Disk limit exceeded while writing a world backup.";
  const stopMap = (unit: components["schemas"]["Unit"]) => {
    if (unit.name !== "map") return;
    unit.observedState = "stopped";
    unit.wantedState = "running";
    unit.runtime.cause = cause;
  };
  await page.route("**/v1/projects/*/units", async (route) => {
    const response = await route.fetch();
    const data: components["schemas"]["UnitList"] = await response.json();
    data.units.forEach(stopMap);
    await route.fulfill({ response, json: data });
  });
  await page.route("**/v1/units/*", async (route) => {
    const response = await route.fetch();
    const data: components["schemas"]["UnitSnapshot"] = await response.json();
    stopMap(data.unit);
    await route.fulfill({ response, json: data });
  });
  await openHome(page);
  const main = page.getByRole("main");
  await main.getByRole("link", { name: "survival", exact: true }).click();
  await main.getByRole("button", { name: "Card view" }).click();
  await expect(main.getByText("Unexpected stop")).toBeVisible();
  await expect(main.getByText(cause)).toHaveCount(0);
  await main.getByRole("button", { name: "Table view" }).click();
  const table = main.getByRole("table", { name: "Servers" });
  const warning = main.getByText("Unexpected stop");
  await expect(table.getByText("Unexpected stop")).toBeVisible();
  await expect(table.getByText(cause)).toHaveCount(0);
  await page.evaluate(() => document.fonts.ready);
  for (const width of [320, 390, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(table).toHaveCount(width < 768 ? 0 : 1);
    const fits = await warning.evaluate((badge) => {
      const cell = badge.closest('td, [data-slot="card"], li')?.getBoundingClientRect();
      const bounds = badge.getBoundingClientRect();
      const range = document.createRange();
      if (badge.lastChild === null) return false;
      range.selectNodeContents(badge.lastChild);
      return (
        cell !== undefined &&
        bounds.left >= cell.left &&
        bounds.right <= cell.right &&
        range.getClientRects().length === 1 &&
        badge.scrollWidth <= badge.clientWidth
      );
    });
    expect(fits, `Unexpected stop should fit at ${width}px`).toBe(true);
  }
  await table.getByRole("link", { name: "map", exact: true }).click();
  await expect(main.getByRole("alert").getByText(cause)).toBeVisible();
  // The page shows what the list knew before its own read answers: let that read finish.
  await page.unrouteAll({ behavior: "wait" });
});

test("aligns server metrics with their labels as the table collapses", async ({ page }) => {
  await openHome(page);
  const main = page.getByRole("main");
  await main.getByRole("link", { name: "survival", exact: true }).click();
  await main.getByRole("button", { name: "Table view" }).click();
  const table = main.getByRole("table", { name: "Servers" });
  const paper = table
    .getByRole("row")
    .filter({ has: page.getByRole("link", { name: "paper", exact: true }) });
  const traffic = paper.getByRole("button", { name: /^Network traffic for paper,/u });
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
    const labels = headings.getByRole("button");
    const values = paper.getByText(/^\d+%$/u).or(traffic);
    const leftEdges = (elements: Element[]) =>
      elements.map((el) => Math.round(el.getBoundingClientRect().left));
    const expected = await labels.evaluateAll(leftEdges);
    expect(expected).toHaveLength(3);
    expect(await values.evaluateAll(leftEdges), `Metric columns at ${width}px`).toEqual(expected);
  }
});

test("keeps power controls on the unit page and traffic details in both views @mobile", async ({
  page,
  isMobile,
}) => {
  await openHome(page);
  const main = page.getByRole("main");
  await openSurvival(page);
  const servers = main.getByRole("region", { name: "Servers" });
  if (isMobile) await expect(servers.getByRole("group", { name: "Server view" })).toBeHidden();
  if (isMobile) await servers.getByRole("button", { name: "Details for paper" }).tap();
  for (const view of isMobile ? ["List"] : ["Card", "Table"]) {
    if (!isMobile) await servers.getByRole("button", { name: `${view} view` }).click();
    const traffic = servers.getByRole("button", { name: /^Network traffic for paper,/u });
    await expect(traffic).toBeVisible({ timeout: 12_000 });
    await expect(servers.getByRole("button", { name: /^(Start|Stop|Restart)\b/u })).toHaveCount(0);
    await expect(traffic).toHaveText(/B\/s/u);
    await traffic.click();
    const details = page.getByRole("dialog", { name: "Network traffic for paper" });
    await expect(details.getByText("In", { exact: true })).toBeVisible();
    await expect(details.getByText("Out", { exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(details).toBeHidden();
  }
  await servers.getByRole("link", { name: "paper", exact: true }).click();
  if (isMobile) {
    const dock = main.getByRole("region", { name: "Server actions" });
    await expect(main.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
    await expect(dock).toBeVisible();
    await atRest(page);
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 800 });
      await expect(dock).toBeInViewport();
      const bounds = await dock.getByRole("button").evaluateAll((buttons) =>
        buttons.map((button) => {
          const { top, right, width, height } = button.getBoundingClientRect();
          return { top, right, width, height };
        }),
      );
      expect(new Set(bounds.map((button) => button.top)).size).toBe(1);
      for (const button of bounds) {
        expect(button.right).toBeLessThanOrEqual(width);
        expect(Math.min(button.width, button.height)).toBeGreaterThanOrEqual(44);
      }
    }
    await dock.getByRole("button", { name: "Power actions" }).click();
    const sheet = page.getByRole("dialog");
    for (const name of ["Update", "Restart", "Stop"]) {
      await expect(
        sheet.getByRole("button", { name, exact: true }).locator("svg").first(),
      ).toBeVisible();
    }
    await sheet.getByRole("button", { name: "Restart", exact: true }).click();
    await expect(sheet.getByText("Restart paper?")).toBeVisible();
    await sheet.getByRole("button", { name: "Cancel" }).click();
    await expect(sheet.getByRole("button", { name: "Restart", exact: true })).toBeVisible();
  } else {
    const actions = main.getByRole("group", { name: "Server actions" });
    for (const name of ["Update", "Restart", "Stop", "More actions"]) {
      await expect(actions.getByRole("button", { name, exact: true }).locator("svg")).toBeVisible();
    }
  }
});

test(
  "skips to content, focuses each new page's heading, and titles the tab after it",
  { tag: "@mobile" },
  async ({ page }) => {
    await openHome(page);
    await expect(page).toHaveTitle("Fleet - alloco");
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
    await expect(page).toHaveTitle("paper - alloco");
    // Switching tabs keeps the same screen: focus stays on the tab, the title on the server.
    await tab(page, "Console");
    await expect(page).toHaveURL(/\/console$/u);
    await expect(section(page, "Console")).toBeFocused();
    await expect(page).toHaveTitle("paper - alloco");
  },
);

test("keeps the chosen volume when the project changes during a mount", async ({
  page,
  request,
}) => {
  const node = await other(request);
  const path = `/v1/projects/${node.project}/volumes`;
  const create = (name: string) =>
    node.call<{ id: string }>("POST", path, { name, capBytes: 1024 ** 3 });
  const drop = (id: string) => node.call("DELETE", `/v1/volumes/${id}?deleteBackups=true`);
  const added = new Set<string>();
  try {
    const mine = await create("aa-mine");
    added.add(mine.id);
    await openHome(page);
    await openPaper(page);
    await tab(page, "Volumes");
    await page.getByRole("button", { name: "Mount volume" }).click();
    const dialog = page.getByRole("dialog", { name: "Mount volume" });
    const choice = dialog.getByRole("combobox");
    await expect(choice).toContainText("aa-mine");
    const target = dialog.getByLabel("Mount path in paper");
    await target.fill("/mine");
    const refreshed = page.waitForResponse(
      (response) => pathOf(response.url()) === path && response.request().method() === "GET",
    );
    added.add((await create("aa-first")).id);
    await refreshed;
    await choice.click();
    await expect(page.getByRole("option", { name: "aa-first" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(choice).toContainText("aa-mine");
    await drop(mine.id);
    added.delete(mine.id);
    await expect(dialog.getByText(/no longer available/u)).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
    await expect(target).toHaveValue("/mine");
  } finally {
    await page.goto("about:blank");
    for (const id of added) await drop(id);
  }
});

test("saves a server's mount directly and restarts it to apply", async ({ page }) => {
  await openHome(page);
  await openPaper(page);
  await tab(page, "Volumes");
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

test(
  "includes a volume's managed files in its backups only once confirmed",
  { tag: "@mobile" },
  async ({ page, refusals }) => {
    await openHome(page);
    await openPaper(page);
    await tab(page, "Volumes");
    const badge = page.getByRole("list", { name: "Volumes" }).getByText("Managed files in backups");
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
      if (!compact(page)) return;
      const details = page.getByRole("button", { name: "Details for world", exact: true });
      if ((await details.getAttribute("aria-expanded")) !== "true") await details.click();
      await expect(details).toHaveAttribute("aria-expanded", "true");
      await expect(page.getByRole("combobox", { name: "Backup policy for world" })).toBeVisible();
    };
    await reveal();
    // Each width runs on the same node: start from off, which asks nothing.
    if (await badge.isVisible()) {
      await setting();
      await expect(badge).toBeHidden();
    }
    await setting();
    await expect(confirm).toContainText("Anyone who can download");
    await confirm.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(badge).toBeHidden();
    await setting();
    await confirm.getByRole("button", { name: "Include managed files", exact: true }).click();
    await expect(badge).toBeVisible();
    const marked = page.getByRole("cell", { name: /Managed files/u });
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
      "**/v1/volumes/*/backup-policy",
      async (route) => {
        refusals.push({ method: "PUT", path: pathOf(route.request().url()), status: 409 });
        await route.fulfill({
          status: 409,
          json: { title: "Backup settings changed", status: 409 },
        });
      },
      { times: 1 },
    );
    await setting();
    await expect(
      page
        .getByRole("region", { name: "Notifications" })
        .getByText("Backup settings changed", { exact: true }),
    ).toBeVisible();
    await expect(badge).toBeVisible();
    await setting();
    await expect(confirm).toBeHidden();
    await expect(badge).toBeHidden();
    await tab(page, "Backups");
    await expect(marked).toHaveCount(before + 1);
  },
);

test(
  "stops and starts a server and sees its live state change",
  { tag: "@mobile" },
  async ({ page }) => {
    await openHome(page);
    await openPaper(page);
    const state = page
      .getByRole("main")
      .getByText(/^(Running|Stopped|Starting|Stopping)$/u)
      .first();
    await expect(state).toHaveText("Running");
    const power = page.getByRole("button", { name: "Power actions" });
    if (compact(page)) await power.click();
    await page.getByRole("button", { name: "Stop", exact: true }).click();
    if (compact(page)) await page.getByRole("button", { name: "Stop server", exact: true }).click();
    await expect(state).toHaveText("Stopped", { timeout: 20_000 });
    await expect(page.getByRole("log", { name: "Console output" })).toHaveCount(0);
    if (compact(page)) await power.click();
    await page.getByRole("button", { name: "Start", exact: true }).click();
    await expect(state).toHaveText("Running", { timeout: 20_000 });
    if (compact(page)) await tab(page, "Console");
    await expect(page.getByRole("log", { name: "Console output" })).toBeVisible();
  },
);

test(
  "pins the console to the overview and sends commands there",
  { tag: "@mobile" },
  async ({ page }) => {
    await openHome(page);
    await openPaper(page);
    const output = page.getByRole("log", { name: "Console output" });
    const command = page.getByRole("textbox", { name: "Command", exact: true });
    if (compact(page)) {
      const preview = page.getByRole("region", { name: "Console", exact: true });
      await expect(preview).toBeVisible();
      await expect(command).toHaveCount(0);
      await preview.getByRole("link", { name: "Open" }).click();
      await expect(command).toBeEnabled({ timeout: 20_000 });
      await expect(section(page, "Console")).toHaveAttribute("aria-current", "page");
      await page.getByRole("button", { name: "Log options" }).click();
      await page.getByRole("menuitem", { name: "Unpin from overview" }).click();
      await tab(page, "Overview");
      await expect(preview).toHaveCount(0);
      return;
    }
    await expect(output).toBeVisible();
    await expect(command).toBeEnabled({ timeout: 20_000 });
    await command.fill("say hello from the overview");
    await command.press("Enter");
    await expect(command).toHaveValue("");
    await page.getByRole("button", { name: "Unpin from overview" }).click();
    await expect(output).toBeHidden();
    await page.reload();
    await expect(page.getByRole("region", { name: "Usage" })).toBeVisible();
    await expect(output).toBeHidden();
    await tab(page, "Console");
    await page.getByRole("button", { name: "Log options" }).click();
    await page.getByRole("menuitem", { name: "Pin to overview" }).click();
    await tab(page, "Overview");
    await expect(output).toBeVisible();
    await page.getByRole("link", { name: "Open full console" }).click();
    await expect(page.getByRole("tab", { name: "Console" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
  },
);

test("keeps Fleet creation controls aligned and independently tappable @mobile", async ({
  page,
  isMobile,
}) => {
  test.skip(!isMobile, "phone toolbar");
  await openHome(page);
  const main = page.getByRole("main");
  const project = main.getByRole("button", { name: "New project", exact: true });
  const server = main.getByRole("button", { name: "New server", exact: true });
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await atRest(page);
    await expectCompactTarget(project);
    await expectCompactTarget(server);
    expect((await project.boundingBox())?.y).toBe((await server.boundingBox())?.y);
  }
});

test("keeps Overview shortcuts level when Activity has a timestamp @mobile", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openHome(page);
  await openPaper(page);
  const links = page.getByRole("navigation", { name: "Quick sections" }).getByRole("link");
  await expect(links).toHaveCount(3);
  await expect(links.filter({ hasText: "Activity" }).locator("time")).toBeVisible();
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await atRest(page);
    expect(
      await links.evaluateAll((rows) => rows.map((row) => row.getBoundingClientRect().height)),
    ).toEqual([48, 48, 48]);
  }
});

test("keeps the active Overview height steady as readings arrive @mobile", async ({ page }) => {
  const held = Promise.withResolvers<void>();
  await openHome(page);
  await page.route("**/v1/units/*/metrics", async (route) => {
    await held.promise;
    await route.continue();
  });
  const usage = page.getByRole("region", { name: "Usage" });
  const height = () => usage.evaluate((element) => element.getBoundingClientRect().height);
  try {
    await openPaper(page);
    await expect(usage).toBeVisible();
    const before = await height();
    held.resolve();
    await expect(usage.getByRole("img", { name: /CPU usage/u })).toBeVisible({ timeout: 15000 });
    await atRest(page);
    expect(await height()).toBe(before);
  } finally {
    held.resolve();
    await page.unrouteAll({ behavior: "wait" });
  }
});

test(
  "changes the overview time range and inspects network traffic",
  { tag: "@mobile" },
  async ({ page }) => {
    await openHome(page);
    await openPaper(page);
    const usage = page.getByRole("region", { name: "Usage" });
    await expect(usage).toBeVisible();
    const range = page.getByRole("combobox", { name: "Time range" });
    if (await range.isVisible()) {
      if (compact(page)) {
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
  },
);

test("opens the console and sends it a command", { tag: "@mobile" }, async ({ page }) => {
  await openHome(page);
  await openPaper(page);
  await tab(page, "Console");
  const command = page.getByRole("textbox", { name: "Command", exact: true });
  await expect(command).toBeEnabled({ timeout: 20_000 });
  await expect(page.getByRole("main").getByText("Live", { exact: true })).toHaveCount(0);
  if (compact(page)) {
    await expectCompactTarget(page.getByRole("button", { name: "Power actions, paper" }));
    await expect(page.getByRole("region", { name: "Server actions" })).toHaveCount(0);
  }
  await command.fill("say hello from the smoke");
  await command.press("Enter");
  await expect(command).toHaveValue("");
});

const withSavedRun = async (page: Page, halted = false) => {
  const id = "run_01j0qp00000000000000000000";
  const at = "2026-10-12T10:15:10Z";
  await page.route("**/v1/units/*/runs?*", async (route) => {
    const response = await route.fetch();
    const data: components["schemas"]["UnitRunList"] = await response.json();
    if (halted) data.runs = [];
    data.runs.push({
      id,
      startedAt: "2026-10-12T10:11:10Z",
      exitedAt: at,
      cause: "oom",
      exitCode: 137,
      hasLogs: true,
    });
    await route.fulfill({ response, json: data });
  });
  await page.route(`**/v1/units/*/runs/${id}/logs`, async (route) => {
    const logs: components["schemas"]["RunLogs"] = {
      lines: [{ seq: 1, stream: "stderr", at, text: "Out of \u001b[31mmemory\u001b[0m" }],
      available: true,
      truncated: false,
    };
    await route.fulfill({ json: logs });
  });
  return id;
};

test("opens saved logs from a halted server without a live command field @mobile", async ({
  page,
  request,
}) => {
  const id = await withSavedRun(page, true);
  await page.route("**/v1/units/*", async (route) => {
    const response = await route.fetch();
    const data: components["schemas"]["UnitSnapshot"] = await response.json();
    data.unit.observedState = "halted";
    data.unit.runtime.cause = "Failed to start";
    await route.fulfill({ response, json: data });
  });
  await openHome(page);
  const node = await other(request);
  await page.goto(`/o/${node.org}/servers/${node.paper}`);
  const link = page.getByRole("link", { name: /Open saved logs/u });
  await expect(link).toBeVisible();
  await link.click();
  await expect(page).toHaveURL(new RegExp(`[?]run=${id}$`, "u"));
  await expect(page.getByRole("log", { name: "Run output" })).toContainText("Out of memory");
  await expect(page.getByRole("textbox", { name: "Command", exact: true })).toHaveCount(0);
  await page.goBack();
  await expect(link).toBeVisible();
});

test(
  "finds live output and visits a saved run without sending the draft",
  { tag: "@mobile" },
  async ({ page }) => {
    const id = await withSavedRun(page);
    await openHome(page);
    await openPaper(page);
    await tab(page, "Console");
    const command = page.getByRole("textbox", { name: "Command", exact: true });
    await expect(command).toBeEnabled({ timeout: 20_000 });
    const word = `pear-${Date.now()}`;
    const sent = `say ${word} ${word}`;
    await command.fill(sent);
    await command.press("Enter");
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
  },
);

test(
  "keeps a found line visible and reports command errors on an old crash link",
  { tag: "@mobile" },
  async ({ page }) => {
    await openHome(page);
    await openPaper(page);
    await tab(page, "Console");
    await page.routeWebSocket(/\/v1\/units\/[^/]+\/console(?:\?|$)/u, (socket) => {
      for (let seq = 1; seq <= 90; seq++) {
        socket.send(
          JSON.stringify({
            type: "line",
            seq,
            at: "2026-10-12T10:15:10Z",
            stream: "stdout",
            text: seq === 18 ? "Checkpoint saved" : `Wave ${seq}`,
          }),
        );
      }
      socket.send(JSON.stringify({ type: "ready", latestSeq: 90 }));
      socket.onMessage(() =>
        socket.send(
          JSON.stringify({
            type: "error",
            code: "not_attached",
            message: "Console input is unavailable.",
          }),
        ),
      );
    });
    await page.goto(`${page.url()}?crashed=2000-01-01T00:00:00Z`);
    await expect(page.getByText("No saved logs found for that crash.")).toBeVisible();
    const output = page.getByRole("log", { name: "Console output" });
    const result = output.getByText("Checkpoint saved");
    await expect(output.getByText("Wave 90", { exact: true })).toBeInViewport();
    await output.press("/");
    const find = page.getByRole("textbox", { name: "Find in logs" });
    await find.fill("Checkpoint");
    await expect(output.locator("mark[aria-current]")).toBeInViewport();
    await page.getByRole("button", { name: "Next match" }).press("Escape");
    const latest = page.getByRole("button", { name: "Jump to latest" });
    await expect(latest).toBeVisible();
    await expect(result).toBeInViewport();
    // The log fades towards the lines beyond it, and the button takes no room from them.
    const beyond = () =>
      output.evaluate((log) =>
        ["start", "end"].map(
          (edge) =>
            Number.parseFloat(
              getComputedStyle(log).getPropertyValue(`--scroll-area-overflow-y-${edge}`),
            ) > 0,
        ),
      );
    expect(await output.evaluate((log) => getComputedStyle(log).maskImage)).toContain("gradient");
    await expect.poll(beyond).toEqual([true, true]);
    const height = (await output.boundingBox())?.height;
    await latest.click();
    await expect(result).not.toBeInViewport();
    await expect(latest).toHaveCount(0);
    await expect.poll(beyond).toEqual([true, false]);
    expect((await output.boundingBox())?.height).toBe(height);
    const command = page.getByRole("textbox", { name: "Command", exact: true });
    await command.fill("status");
    await command.press("Enter");
    await expect(page.getByText("Console input is unavailable.")).toBeVisible();
  },
);

test("keeps Activity selected while Jump opens and closes @mobile", async ({ page }) => {
  test.skip(!compact(page), "the dock is mobile only");
  await openHome(page);
  const dock = page.getByRole("navigation", { name: "Main", exact: true });
  const activity = dock.getByRole("link", { name: "Activity" });
  const jump = dock.getByRole("button", { name: "Jump to server" });
  await activity.click();
  await expect(activity).toHaveAttribute("aria-current", "page");
  await jump.click();
  const sheet = page.getByRole("dialog", { name: "Jump to server" });
  await expect(sheet).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();
  await expect(jump).toBeFocused();
  await expect(activity).toHaveAttribute("aria-current", "page");
  await dock.getByRole("link", { name: "Fleet" }).click();
  await expect(page.getByRole("heading", { name: "Fake Games" })).toBeVisible();
});

test("jumps between servers on a phone without carrying over the last run @mobile", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openHome(page);
  await page
    .getByRole("navigation", { name: "Main", exact: true })
    .getByRole("button", { name: "Jump" })
    .click();
  const dialog = page.getByRole("dialog", { name: "Jump to server" });
  const find = dialog.getByRole("textbox", { name: "Find a server or project" });
  await find.fill("nothing-matches");
  await page.evaluate(() => {
    const viewport = window.visualViewport!;
    Object.defineProperty(viewport, "height", { configurable: true, value: 510 });
    viewport.dispatchEvent(new Event("resize"));
  });
  await expect
    .poll(() => dialog.evaluate((el) => el.getBoundingClientRect().bottom))
    .toBeLessThanOrEqual(511);
  await page.evaluate(() => {
    const viewport = window.visualViewport!;
    Reflect.deleteProperty(viewport, "height");
    viewport.dispatchEvent(new Event("resize"));
  });
  await expect(dialog.getByText("No matching servers")).toBeVisible();
  await find.fill("PAPER");
  await expect(dialog.getByRole("link", { name: /paper/u })).toBeVisible();
  await find.press("Enter");
  await expect(page.getByRole("heading", { name: "paper", level: 1 })).toBeVisible();
  await tab(page, "Console");
  await expect(page).toHaveURL(/\/console$/u);
  const old = `${page.url()}?crashed=2000-01-01T00:00:00Z`;
  await page.goto(old);
  await expect(page.getByText("No saved logs found for that crash.")).toBeVisible();
  await page
    .getByRole("button", { name: /Switch server/u })
    .first()
    .click();
  await find.fill("survival");
  await dialog.getByRole("link", { name: /^map /u }).click();
  await expect(page).toHaveURL(/\/console$/u);
  await expect(page.getByRole("heading", { name: "map", level: 1 })).toBeVisible();
  await expect(page.getByRole("log")).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Command", exact: true })).toHaveCount(0);
  await page.goBack();
  await expect(page).toHaveURL(old);
  await expect(dialog).toBeHidden();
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

test("searches all organisations from Jump in a phone sheet @mobile", async ({ page }) => {
  test.skip(!compact(page), "the dock is mobile only");
  await openHome(page);
  const jump = page
    .getByRole("navigation", { name: "Main", exact: true })
    .getByRole("button", { name: "Jump to server" });
  const all = async () => {
    await jump.click();
    await page
      .getByRole("dialog", { name: "Jump to server" })
      .getByRole("button", { name: "Search all organisations" })
      .click();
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
  await page.evaluate(() => {
    const viewport = window.visualViewport!;
    Object.defineProperty(viewport, "height", { configurable: true, value: 510 });
    viewport.dispatchEvent(new Event("resize"));
  });
  await expect
    .poll(() => sheet.evaluate((el) => el.getBoundingClientRect().bottom))
    .toBeLessThanOrEqual(511);
  expect(await input.evaluate((el) => el.getBoundingClientRect().bottom)).toBeLessThanOrEqual(510);
  await expect(input).toBeFocused();
  await page.evaluate(() => {
    const viewport = window.visualViewport!;
    Reflect.deleteProperty(viewport, "height");
    viewport.dispatchEvent(new Event("resize"));
  });
  await paper.click();
  await expect(page.getByRole("heading", { name: "paper", level: 1 })).toBeVisible();
  await expect(sheet).toBeHidden();
});

test("opens Search directly, as a sheet on a phone and a dialog on desktop @mobile", async ({
  page,
}) => {
  await openHome(page);
  const phone = compact(page);
  // Fleet folds the phone header away; Activity keeps its search button.
  if (phone) {
    await page
      .getByRole("navigation", { name: "Main", exact: true })
      .getByRole("link", { name: "Activity" })
      .click();
  }
  const trigger = phone
    ? page.getByRole("button", { name: "Search all organisations" })
    : page.locator("header").getByRole("button", { name: /^Search/u });
  await trigger.click();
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

test("shows logs without an input for a service", { tag: "@mobile" }, async ({ page }) => {
  await openHome(page);
  await openSurvival(page);
  await page.getByRole("link", { name: "map", exact: true }).first().click();
  await tab(page, "Logs");
  await expect(page.getByRole("log")).toBeVisible();
  if (compact(page)) {
    const dock = page.getByRole("region", { name: "Server actions" });
    await expect(dock).toBeInViewport({ ratio: 1 });
    await expect(dock.getByRole("button", { name: "Switch" })).toBeVisible();
    await expect(dock.getByRole("button", { name: "Power actions" })).toBeVisible();
    await expect(dock.getByRole("button", { name: "Logs" })).toHaveCount(0);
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

test("explains file modes without opening the file @mobile", async ({ page }) => {
  await openHome(page);
  await openPaper(page);
  await tab(page, "Files");
  const toggle = page.getByRole("button", { name: "Show permissions" });
  await expectCompactTarget(toggle);
  await toggle.click();
  const mode = page.getByRole("button", {
    name: "Permissions for server.properties, Others can read",
  });
  if (compact(page)) {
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
});

test("discloses sidebar project actions for pointer, keyboard and touch @mobile", async ({
  page,
}) => {
  await openHome(page);
  const mobile = compact(page);
  if (mobile) await page.locator('[data-slot="sidebar-trigger"]').first().click();
  const row = page.locator("[data-sidebar-project]").filter({ hasText: "survival" }).first();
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

test("opens a file, edits it and saves it", { tag: "@mobile" }, async ({ page }) => {
  await openHome(page);
  await openPaper(page);
  await tab(page, "Files");
  await properties(page).click();
  const editor = page.getByRole("textbox").filter({ hasText: "motd=" }).first();
  await expect(editor).toBeVisible();
  const line = `smoke=${Date.now()}`;
  await editor.click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type(`\n${line}`);
  const unsaved = page.getByText("Unsaved changes");
  await expect(unsaved).toBeVisible();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  // Save is disabled while it writes too: the write has landed once nothing is unsaved.
  await expect(unsaved).toBeHidden();
  await expect(page.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
  // Read back from the node, not from the editor's own state: `?file=` reopens the file on reload.
  await page.reload();
  await expect(page.getByText(line)).toBeVisible();
});

test(
  "returns to the sorted folder without reviving discarded edits",
  { tag: "@mobile" },
  async ({ page }) => {
    await openHome(page);
    await openPaper(page);
    await tab(page, "Files");
    const table = page.getByRole("table");
    const size = table.getByRole("button", { name: "Size" });
    await size.click();
    const file = table.getByRole("button", { name: "server.properties", exact: true });
    await file.click();
    const editor = page.getByRole("textbox", { name: "Contents of /data/server.properties" });
    await editor.focus();
    await page.keyboard.press("ControlOrMeta+End");
    await page.keyboard.insertText("\ndiscarded=yes");
    await expect(page.getByText("Unsaved changes")).toBeVisible();
    await page.getByRole("button", { name: "Close file" }).click();
    await page.getByRole("button", { name: "Discard changes" }).click();
    await expect(table.getByRole("columnheader", { name: "Size" })).toHaveAttribute(
      "aria-sort",
      "ascending",
    );
    await file.click();
    await expect(editor).toBeVisible();
    await expect(editor).not.toContainText("discarded=yes");
    await expect(page.getByText("Unsaved changes")).toBeHidden();
  },
);

/**
 * The second caller of the flows below: another person, an agent token or the server itself,
 * acting on the same thing while the person in the browser works on it.
 */
const other = async (request: APIRequestContext) => {
  const origin = { origin: nodeOf(test.info().parallelIndex).url };
  const ok = async <T>(response: Promise<import("@playwright/test").APIResponse>): Promise<T> => {
    const answer = await response;
    expect(answer.ok(), `${answer.status()} ${answer.url()} ${await answer.text()}`).toBe(true);
    const type = answer.headers()["content-type"] ?? "";
    return (type.includes("json") ? await answer.json() : await answer.text()) as T;
  };
  await ok(request.post("/v1/auth/login", { data: ADMIN, headers: origin }));
  const orgs = await ok<{ organisations: Array<{ id: string; name: string }> }>(
    request.get("/v1/orgs"),
  );
  const org = orgs.organisations.find((each) => each.name === "Fake Games")?.id ?? "";
  const projects = await ok<{ projects: Array<{ id: string; name: string }> }>(
    request.get(`/v1/orgs/${org}/projects`),
  );
  const project = projects.projects.find((each) => each.name === "survival")?.id ?? "";
  const units = await ok<{ units: Array<{ id: string; name: string }> }>(
    request.get(`/v1/projects/${project}/units`),
  );
  const paper = units.units.find((each) => each.name === "paper")?.id ?? "";
  const wait = async (operationId: string) => {
    await expect
      .poll(
        async () =>
          (await ok<{ operation: { state: string } }>(request.get(`/v1/operations/${operationId}`)))
            .operation.state,
        { timeout: 20_000 },
      )
      .toBe("done");
  };
  const content = (path: string) =>
    `/v1/units/${paper}/files/content?path=${encodeURIComponent(path)}`;
  return {
    org,
    project,
    paper,
    /** Any other request, as the node's API takes it. */
    call: <T>(method: string, path: string, data?: unknown) =>
      ok<T>(
        request.fetch(path, { method, headers: origin, ...(data === undefined ? {} : { data }) }),
      ),
    /** A request that may be refused, answering only its HTTP status. */
    status: async (method: string, path: string) =>
      (await request.fetch(path, { method, headers: origin })).status(),
    read: (path: string) => ok<string>(request.get(content(path))),
    write: (path: string, data: string | Buffer) =>
      ok(
        request.put(content(path), {
          data,
          headers: { ...origin, "content-type": "application/octet-stream", "if-match": "*" },
        }),
      ),
    remove: async (path: string) =>
      wait(
        (
          await ok<{ operationId: string }>(
            request.post(`/v1/units/${paper}/files/delete`, { data: { path }, headers: origin }),
          )
        ).operationId,
      ),
    /** Uploads `data` in the chunks the node asks for, as large as the editor would refuse. */
    upload: async (path: string, data: Buffer) => {
      const made = await ok<{ id: string; chunkBytes: number }>(
        request.post(`/v1/units/${paper}/uploads`, {
          data: { path, totalBytes: data.length, ifMatch: null },
          headers: origin,
        }),
      );
      for (let offset = 0; offset < data.length; offset += made.chunkBytes) {
        await ok(
          request.put(`/v1/uploads/${made.id}/chunks?offset=${offset}`, {
            data: data.subarray(offset, offset + made.chunkBytes),
            headers: { ...origin, "content-type": "application/octet-stream" },
          }),
        );
      }
      const landing = await ok<{ operationId: string }>(
        request.post(`/v1/uploads/${made.id}/complete`, { headers: origin }),
      );
      await wait(landing.operationId);
    },
    unit: async () =>
      (
        await ok<{
          unit: {
            revision: number;
            observedState: string;
            startsAfter: string[];
            limits: { cpuMillis: number; memoryMiB: number; pidsLimit: number };
          };
        }>(request.get(`/v1/units/${paper}`))
      ).unit,
    patch: (data: unknown) => ok(request.patch(`/v1/units/${paper}`, { data, headers: origin })),
    power: (verb: "start" | "stop") =>
      ok(request.post(`/v1/units/${paper}/actions/${verb}`, { headers: origin })),
    wait,
  };
};

test("shares short panel links and keeps old file bookmarks working", async ({ page, request }) => {
  const { org, project, paper } = await other(request);
  const home = `/o/${org.slice(-10)}`;
  const survival = `/projects/${project.slice(-10)}`;
  const server = `/servers/${paper.slice(-10)}`;
  const files = `${server}/files?path=%2Fdata`;
  const lookups: string[] = [];
  page.on("request", (sent) => {
    const path = pathOf(sent.url());
    if (path.startsWith("/v1/links/")) lookups.push(path);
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

  await page.goto(`/o/${org}/servers/${paper}/files?path=%2Fdata`);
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
    `/v1/links/org/${org.slice(-10)}`,
    `/v1/links/project/${project.slice(-10)}`,
    `/v1/links/unit/${paper.slice(-10)}`,
  ]);
});

test("offers a way home from an unavailable short link", async ({ page, refusals }) => {
  refusals.push({ method: "GET", path: "/v1/links/unit/0000000000", status: 404 });
  await page.goto("/servers/0000000000/console");
  await expect(page.getByText("Page not found", { exact: true })).toBeVisible();
  await page.getByRole("link", { name: "Go home" }).click();
  await expect(page.getByRole("heading", { name: "Fake Games" })).toBeVisible();
});

test(
  "highlights managed YAML in the read-only preview and the editor",
  { tag: "@mobile" },
  async ({ page, request }) => {
    const node = await other(request);
    const files = `/v1/units/${node.paper}/managed-files`;
    const target = "/data/application.yaml";
    const content = [
      "server:",
      '  name: "{{SERVER_NAME}}"',
      '  url: "https://{{ HOST }}{{PATH}}"',
      '  literal: "{{{{LITERAL}}"',
      "  port: 8080 # HTTP",
    ].join("\n");
    const variables = ["{{SERVER_NAME}}", "{{ HOST }}", "{{PATH}}"];
    const read = async () =>
      (await node.call<components["schemas"]["ManagedFileList"]>("GET", files)).files.find(
        (file) => file.target === target,
      );
    // On a running server the managed version only reaches the volume at the next start.
    await node.write(target, "previous: true");
    try {
      await openHome(page);
      await openPaper(page);
      await tab(page, "Files");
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
      const templated = dialog.getByRole("checkbox", { name: "Templated" });
      const highlights = editor.locator(".cm-templateVariable");
      await expect(highlights).toHaveCount(0);
      await templated.check();
      await expect(highlights).toHaveText(variables);
      const save = dialog.getByRole("button", { name: "Save", exact: true });
      await save.click();
      await expect(dialog).toBeHidden();

      await page.getByRole("button", { name: "application.yaml", exact: true }).click();
      const preview = page.getByRole("textbox", { name: `Contents of ${target}` });
      await expect(preview).toHaveAttribute("aria-readonly", "true");
      await expect(preview.locator(".cm-templateVariable")).toHaveText(variables);
      const managed = page.getByRole("button", { name: "Managed by alloco" });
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
      await templated.uncheck();
      await expect(highlights).toHaveCount(0);
      await templated.check();
      await editor.press("ControlOrMeta+End");
      await page.keyboard.type(" port");
      await save.click();
      await expect(dialog).toBeHidden();
      expect(await read()).toMatchObject({ content: `${content} port`, templated: true });
      const reads: string[] = [];
      page.on("request", (req) => {
        if (pathOf(req.url()) === `/v1/units/${node.paper}/files/content`) reads.push(req.url());
      });
      // A phone header has no room for Delete: it is in the file's menu.
      const remove = async () => {
        if (!compact(page)) {
          await page.getByRole("button", { name: "Delete managed file" }).click();
          return;
        }
        await page.getByRole("button", { name: "More file actions" }).click();
        await page.getByRole("menuitem", { name: "Delete managed file…" }).click();
      };
      await remove();
      const confirmation = page.getByRole("alertdialog", { name: "Delete managed file?" });
      await confirmation.getByRole("button", { name: "Cancel" }).click();
      await expect(preview).toBeVisible();
      await remove();
      await confirmation.getByRole("button", { name: "Delete file" }).click();
      await expect(page.getByRole("button", { name: "Close file" })).toBeHidden();
      await expect(page).not.toHaveURL(/[?&]file=/u);
      expect(await read()).toBeUndefined();
      expect(reads).toEqual([]);
    } finally {
      const file = await read();
      if (file) await node.call("DELETE", `${files}/${file.id}?revision=${file.revision}`);
      await node.remove(target);
    }
  },
);

test(
  "sorts files by size and copies a complete path from a long row",
  { tag: "@mobile" },
  async ({ page, request }) => {
    const node = await other(request);
    const name = `survival-world-region-backup-for-the-northern-islands-${Date.now()}.tar.gz`;
    const path = `/data/${name}`;
    await node.write(path, "x".repeat(8192));
    try {
      await page.addInitScript(() => {
        Object.defineProperty(navigator, "clipboard", {
          value: {
            writeText: async (text: string) => {
              document.body.dataset["copied"] = text;
            },
          },
        });
      });
      await openHome(page);
      await page.goto(`/o/${node.org}/servers/${node.paper}/files`);
      const table = page.getByRole("table");
      const size = table.getByRole("button", { name: "Size" });
      if (compact(page)) {
        const path = page.getByRole("button", { name: "Copy folder path" });
        await expect(path).toHaveCSS("padding-inline-end", "8px");
        await expect(path).toHaveCSS("height", "32px");
        await expect(size).toHaveCSS("height", "32px");
        const box = await size.boundingBox();
        if (!box) throw new Error("Missing file sort control");
        await page.touchscreen.tap(box.x + box.width / 2, box.y - 4);
      } else await size.click();
      await size.click();
      await expect(table.getByRole("columnheader", { name: "Size" })).toHaveAttribute(
        "aria-sort",
        "descending",
      );
      const action = table.getByRole("button", { name: `Actions for ${name}` });
      await expect(action).toBeInViewport();
      const names = await table.locator("tbody tr").allTextContents();
      expect(names.findIndex((text) => text.includes(name))).toBeLessThan(
        names.findIndex((text) => text.includes("server.properties")),
      );
      await action.click();
      await page.getByRole("menuitem", { name: "Copy path" }).click();
      await expect(page.locator("body")).toHaveAttribute("data-copied", path);
      await page.locator("body").evaluate((body) => body.removeAttribute("data-copied"));
      await table.getByRole("button", { name, exact: true }).click();
      await page.getByRole("button", { name: "Copy file path" }).click();
      await expect(page.locator("body")).toHaveAttribute("data-copied", path);
    } finally {
      await node.remove(path);
    }
  },
);

test("asks before an upload replaces a file that appeared after the folder was listed", async ({
  page,
  request,
  refusals,
}) => {
  const node = await other(request);
  const name = `appeared-${Date.now()}.txt`;
  refusals.push({ method: "POST", path: `/v1/units/${node.paper}/uploads`, status: 409 });
  await openHome(page);
  await page.goto(`/o/${node.org}/servers/${node.paper}/files?path=%2Fdata`);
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

test(
  "keeps the empty label inside a long folder row",
  { tag: "@mobile" },
  async ({ page, request, isMobile }) => {
    const node = await other(request);
    const folder = `uploaded-assets-${crypto.randomUUID()}`;
    const path = `/data/${folder}`;
    await node.call("POST", `/v1/units/${node.paper}/files/mkdir`, { path });
    try {
      await page.setViewportSize({ width: isMobile ? 320 : 1024, height: 844 });
      await page.goto(
        `/o/${node.org}/servers/${node.paper}/files?path=${encodeURIComponent(path)}`,
      );
      if (isMobile) await page.getByRole("button", { name: "Show file tree" }).click();
      const row = page.getByRole("treeitem", { name: `${folder}, empty`, exact: true });
      const label = row.getByText("empty", { exact: true });
      await expect(label).toBeVisible();
      await page.evaluate(() => document.fonts.ready);
      const margin = await label.evaluate((element) => {
        const bounds = element.closest('[role="treeitem"]')?.getBoundingClientRect();
        return (bounds?.right ?? 0) - element.getBoundingClientRect().right;
      });
      expect(margin).toBeGreaterThan(0);
    } finally {
      await node.remove(path);
    }
  },
);

test("keeps a batch upload in its original folder after navigation", async ({ page, request }) => {
  const node = await other(request);
  const folder = `batch-${Date.now()}`;
  const path = `/data/${folder}`;
  const target = `${path}/readme.txt`;
  await node.call("POST", `/v1/units/${node.paper}/files/mkdir`, { path });
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    await node.write(target, "before");
    await openHome(page);
    await page.goto(`/o/${node.org}/servers/${node.paper}/files?path=${encodeURIComponent(path)}`);
    await expect(page.getByRole("button", { name: "Actions for readme.txt" })).toBeVisible();
    const uploads = `**/v1/units/${node.paper}/uploads`;
    await page.route(
      uploads,
      async (route) => {
        await held;
        await route.continue();
      },
      { times: 1 },
    );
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
    await node.remove(path);
  }
});

test("asks before an extraction replaces what is already in the folder", async ({
  page,
  request,
}) => {
  const node = await other(request);
  const name = `smoke-${Date.now()}.tar`;
  await node.write(`/data/${name}`, "an archive");
  try {
    await openHome(page);
    await page.goto(`/o/${node.org}/servers/${node.paper}/files?path=%2Fdata`);
    await page.getByRole("button", { name: `Actions for ${name}` }).click();
    await page.getByRole("menuitem", { name: "Extract here", exact: true }).click();
    // The node found an entry of the archive already there: nothing lands until the person says.
    const replace = page.getByRole("alertdialog", {
      name: "Replace 1 item with archive contents?",
    });
    await expect(replace).toBeVisible();
    await replace.getByRole("button", { name: "Replace and extract", exact: true }).click();
    await expect(replace).toBeHidden();
    await expect(page.getByText("Archive extracted")).toBeVisible();
  } finally {
    await node.remove(`/data/${name}`);
  }
});

test("streams a file too large for the editor to disk", async ({ page, request }) => {
  const node = await other(request);
  const name = `world-${Date.now()}.mca`;
  const bytes = 9 * 1024 * 1024;
  await node.upload(`/data/${name}`, Buffer.alloc(bytes, 7));
  try {
    await openHome(page);
    await page.goto(`/o/${node.org}/servers/${node.paper}/files?path=%2Fdata`);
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

test("follows long archive changes to their end, and says why a broken one failed", async ({
  page,
  request,
}) => {
  const node = await other(request);
  const stamp = Date.now();
  const slow = `pack-${stamp}.slow.tar`;
  const broken = `pack-${stamp}.broken.tar.gz`;
  await node.write(`/data/${slow}`, "an archive");
  await node.write(`/data/${broken}`, "not gzip");
  try {
    await openHome(page);
    await page.goto(`/o/${node.org}/servers/${node.paper}/files?path=%2Fdata`);
    const extract = async (name: string) => {
      await page.getByRole("button", { name: `Actions for ${name}` }).click();
      await page.getByRole("menuitem", { name: "Extract here", exact: true }).click();
    };
    await extract(slow);
    await expect(page.getByRole("status").filter({ hasText: "Extracting…" })).toBeVisible();
    await expect(page.getByText("Archive extracted")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole("status").filter({ hasText: "Extracting…" })).toBeHidden();
    // Compressing holds its dialog open, impossible to dismiss, until the archive exists.
    await page.getByRole("button", { name: `Actions for ${slow}` }).click();
    await page.getByRole("menuitem", { name: "Compress…", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: `Compress ${slow}` });
    await dialog.getByRole("button", { name: /Compress|Create/u }).click();
    await expect(dialog.getByRole("button", { name: "Cancel" })).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeVisible();
    await expect(page.getByText("Archive created")).toBeVisible({ timeout: 20_000 });
    await expect(dialog).toBeHidden();
    await extract(broken);
    const notifications = page.getByRole("region", { name: "Notifications" });
    await expect(notifications.getByText("The file operation failed.")).toBeVisible();
    await expect(notifications.getByText("unexpected end of file")).toBeVisible();
  } finally {
    await node.remove(`/data/${slow}`);
    await node.remove(`/data/${slow}.tar.gz`);
    await node.remove(`/data/${broken}`);
  }
});

test("never saves a rename over one made meanwhile, and keeps theirs", async ({
  page,
  request,
}) => {
  const node = await other(request);
  const orgUrl = `/v1/orgs/${node.org}`;
  type Org = { organisation: { name: string; revision: number } };
  const read = async () => (await node.call<Org>("GET", orgUrl)).organisation;
  const before = await read();
  try {
    await openHome(page);
    await page.goto(`/o/${node.org}/settings`);
    const name = page.getByLabel("Name", { exact: true });
    await expect(name).toHaveValue(before.name);
    await name.fill("Mine Games");
    // Someone else renames it while this page shows the name read before.
    await node.call("PATCH", orgUrl, { name: "Their Games", revision: before.revision });
    await expect(page.getByText("This changed while you were editing")).toBeVisible();
    await expect(page.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
    await page.getByRole("button", { name: "Reload", exact: true }).click();
    await expect(name).toHaveValue("Their Games");
    expect((await read()).name).toBe("Their Games");
  } finally {
    const now = await read();
    await node.call("PATCH", orgUrl, { name: before.name, revision: now.revision });
  }
});

test(
  "keeps unsaved text when the file on disk turns into bytes the editor cannot show",
  { tag: "@mobile" },
  async ({ page, request, refusals }) => {
    const node = await other(request);
    const original = await node.read("/data/server.properties");
    refusals.push({ method: "PUT", path: `/v1/units/${node.paper}/files/content`, status: 409 });
    try {
      await openHome(page);
      await openPaper(page);
      await tab(page, "Files");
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
  },
);

test(
  "keeps start order picks through a search and a concurrent resources edit",
  { tag: "@mobile" },
  async ({ page, request, refusals }) => {
    const node = await other(request);
    const before = await node.unit();
    refusals.push({ method: "PATCH", path: `/v1/units/${node.paper}`, status: 409 });
    try {
      await openHome(page);
      await page.goto(`/o/${node.org}/servers/${node.paper}/settings`);
      await expect(page.getByText("Managed by recipe")).toBeVisible();
      await expect(page.getByRole("button", { name: "Edit process" })).toHaveCount(0);
      await page.getByRole("button", { name: "Edit start order" }).click();
      const dialog = page.getByRole("dialog", { name: "Edit start order" });
      const save = dialog.getByRole("button", { name: "Save", exact: true });
      const search = dialog.getByRole("searchbox");
      const lobby = dialog.getByRole("checkbox", { name: /^lobby/u });
      await expect(save).toBeDisabled();
      await search.fill("LOBBY");
      await lobby.check();
      await search.fill("no-such-server");
      await expect(dialog.getByText("No matching servers")).toBeVisible();
      await search.clear();
      await expect(lobby).toBeChecked();
      const limits = { ...before.limits, pidsLimit: before.limits.pidsLimit + 1 };
      await node.patch({ revision: before.revision, limits });
      await save.click();
      await expect(dialog.getByText("changed while you were editing")).toBeVisible();
      await expect(lobby).toBeChecked();
      await expect(save).toBeEnabled();
      await save.click();
      await expect(dialog).toBeHidden();
      await expect(
        page.getByRole("list", { name: "Wait for" }).getByRole("link", { name: /lobby/u }),
      ).toBeVisible();
      const after = await node.unit();
      expect(after.limits).toEqual(limits);
      expect(after.startsAfter).toHaveLength(before.startsAfter.length + 1);
    } finally {
      await page.goto("about:blank");
      const now = await node.unit();
      await node.patch({
        revision: now.revision,
        startsAfter: before.startsAfter,
        limits: before.limits,
      });
    }
  },
);

test("can retry unchanged limits after a live update failed", async ({ page, request }) => {
  const node = await other(request);
  const path = `/v1/units/${node.paper}`;
  const before = await node.unit();
  await page.route(`**${path}`, async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const response = await route.fetch();
    const data: components["schemas"]["UnitSnapshot"] = await response.json();
    if (data.unit.config !== null) {
      data.unit.config.pendingRestart = true;
      data.unit.config.pendingRestartReasons = ["limits_live_failed"];
    }
    await route.fulfill({ response, json: data });
  });
  await openHome(page);
  await page.goto(`/o/${node.org}/servers/${node.paper}/settings`);
  await page.getByRole("button", { name: "Edit resources" }).click();
  const dialog = page.getByRole("dialog", { name: "Edit resources" });
  await expect(dialog.getByText(/retry applying these limits/u)).toBeVisible();
  const sent = page.waitForRequest((req) => req.method() === "PATCH" && pathOf(req.url()) === path);
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  expect((await sent).postDataJSON()).toMatchObject({ limits: before.limits });
  await expect(dialog).toBeHidden();
  await page.unrouteAll({ behavior: "wait" });
});

test("saves a stale resources edit without reverting what someone else saved meanwhile", async ({
  page,
  request,
  refusals,
}) => {
  const node = await other(request);
  const before = await node.unit();
  refusals.push({ method: "PATCH", path: `/v1/units/${node.paper}`, status: 409 });
  try {
    await openHome(page);
    await page.goto(`/o/${node.org}/servers/${node.paper}/settings`);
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
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    // Refused, then shown again over their change: nothing is sent until Save again.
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

test("shows a state change that happened between the server's read and its stream", async ({
  page,
  request,
}) => {
  const node = await other(request);
  await node.power("stop");
  await expect.poll(async () => (await node.unit()).observedState).toBe("stopped");
  await openHome(page);
  // The organisation's read, which the live stream starts after, is held back.
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(`**/v1/orgs/${node.org}`, async (route) => {
    await held;
    await route.continue();
  });
  try {
    await page.goto(`/o/${node.org}/servers/${node.paper}`);
    const state = page
      .getByRole("main")
      .getByText(/^(Running|Stopped|Starting|Stopping)$/u)
      .first();
    await expect(state).toHaveText("Stopped");
    // It starts after the server was read here and before the stream opens.
    await node.power("start");
    await expect.poll(async () => (await node.unit()).observedState).toBe("running");
  } finally {
    release();
  }
  const state = page
    .getByRole("main")
    .getByText(/^(Running|Stopped|Starting|Stopping)$/u)
    .first();
  await expect(state).toHaveText("Running", { timeout: 20_000 });
});

test("keeps a variable draft when a phone rotates @mobile", async ({ page, request }) => {
  const node = await other(request);
  for (const owner of [`servers/${node.paper}`, `projects/${node.project}`]) {
    const portrait = { width: 390, height: 844 };
    await page.setViewportSize(portrait);
    await page.goto(`/o/${node.org}/${owner}/variables`);
    await page.getByRole("button", { name: "Add variable", exact: true }).click();
    const value = page
      .getByRole("dialog", { name: "Add variable" })
      .getByLabel("Value", { exact: true });
    await value.fill("keep me");
    await page.setViewportSize({ width: 844, height: 390 });
    await expect(page.locator('[data-slot="sidebar-trigger"]').first()).toBeVisible();
    await expect(value).toHaveValue("keep me");
    await page.setViewportSize(portrait);
    await expect(page.locator('[data-slot="sidebar-trigger"]')).toHaveCount(0);
    await expect(value).toHaveValue("keep me");
    await value.clear();
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
  }
});

test("saves a variable once however often Save is pressed, never over a change made meanwhile", async ({
  page,
  request,
  refusals,
}) => {
  const node = await other(request);
  const vars = `/v1/units/${node.paper}/variables`;
  const key = `SMOKE_${Date.now()}`;
  type Listed = { variables: Array<{ key: string; value: string | null; revision: number }> };
  const read = async () =>
    (await node.call<Listed>("GET", vars)).variables.find((v) => v.key === key);
  const set = (value: string, revision: number | null) =>
    node.call("POST", vars, { edits: [{ op: "set", key, kind: "value", value, revision }] });
  await set("original\nsecond line", null);
  refusals.push({ method: "POST", path: vars, status: 409 });
  // The first save is held until both clicks landed, so the second cannot slip in after it.
  let posts = 0;
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(`**${vars}`, async (route) => {
    if (route.request().method() === "POST" && ++posts === 1) await held;
    await route.continue();
  });
  try {
    await openHome(page);
    await page.goto(`/o/${node.org}/servers/${node.paper}/variables`);
    await page.getByRole("button", { name: `Actions for ${key}` }).click();
    await page.getByRole("menuitem", { name: "Edit…", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: `Edit ${key}` });
    const value = dialog.getByLabel("Value", { exact: true });
    await expect(value).toHaveValue("original\nsecond line");
    await value.fill("mine\nsecond line");
    // Someone else changes it while this dialog is open.
    await set("theirs", (await read())?.revision ?? null);
    await dialog.getByRole("button", { name: "Save", exact: true }).dblclick();
    release();
    await expect(dialog.getByText(`${key} changed`)).toBeVisible();
    await expect(dialog.getByText(/^Current value: theirs\./u)).toBeVisible();
    expect(posts).toBe(1);
    expect((await read())?.value).toBe("theirs");
    // Saving again is the person's decision, made with theirs on screen.
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await expect(dialog).toBeHidden();
    expect((await read())?.value).toBe("mine\nsecond line");
  } finally {
    release();
    const now = await read();
    if (now !== undefined) {
      await node.call("POST", vars, { edits: [{ op: "remove", key, revision: now.revision }] });
    }
  }
});

test(
  "overrides a project secret and restores inheritance without revealing it",
  { tag: "@mobile" },
  async ({ page, request }) => {
    const node = await other(request);
    const project = `/v1/projects/${node.project}/variables`;
    const unit = `/v1/units/${node.paper}/variables`;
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
      await openHome(page);
      await page.goto(`/o/${node.org}/servers/${node.paper}/variables`);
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
  },
);

test("never saves a budget draft over a change made since it began", async ({ page, request }) => {
  const node = await other(request);
  type Org = { revision: number; budget: Record<string, number | null> };
  const org = async () =>
    (await node.call<{ organisation: Org }>("GET", `/v1/orgs/${node.org}`)).organisation;
  const before = await org();
  const disk = (before.budget["diskMiB"] ?? 65_536) - 1024;
  try {
    await openHome(page);
    await page.goto(`/o/${node.org}/budget`);
    await page.getByRole("button", { name: "Edit budget", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Edit budget" });
    const cpu = dialog.getByRole("spinbutton", { name: "CPU" });
    await cpu.fill("7");
    await cpu.press("Tab");
    // Someone else lowers the disk budget after this draft began.
    await node.call("PUT", `/v1/orgs/${node.org}/budget`, {
      ...before.budget,
      diskMiB: disk,
      revision: before.revision,
    });
    await expect(dialog.getByText("This changed while you were editing")).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Save budget" })).toBeDisabled();
    // Their change shows once the person reloads it, and theirs stays when the draft saves.
    await dialog.getByRole("button", { name: "Reload", exact: true }).click();
    await cpu.fill("7");
    await cpu.press("Tab");
    await dialog.getByRole("button", { name: "Save budget", exact: true }).click();
    await expect(dialog).toBeHidden();
    const after = await org();
    expect(after.budget["cpuMillis"]).toBe(7000);
    expect(after.budget["diskMiB"]).toBe(disk);
  } finally {
    const now = await org();
    await node.call("PUT", `/v1/orgs/${node.org}/budget`, {
      ...before.budget,
      revision: now.revision,
    });
  }
});

test(
  "keeps the page and its unsaved text while the node does not answer, and says so",
  { tag: "@mobile" },
  async ({ page, request, refusals }) => {
    const node = await other(request);
    for (const path of ["/v1/me", "/v1/events", `/v1/orgs/${node.org}`]) {
      refusals.push({ method: "GET", path, status: 503 });
    }
    await openHome(page);
    await openPaper(page);
    await tab(page, "Files");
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
    await page.route("**/v1/me", down);
    await page.route("**/v1/events?**", down);
    await page.route(`**/v1/orgs/${node.org}`, down);
    // Back online, the streams open again: into the outage.
    await page.evaluate(() => globalThis.dispatchEvent(new Event("online")));
    const notice = page.getByRole("status").filter({ hasText: /^Reconnecting$/u });
    await expect(notice).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText("unsaved=kept")).toBeVisible();
    await expect(page.getByText("Unsaved changes")).toBeVisible();
    await page.unrouteAll({ behavior: "wait" });
    await expect(notice).toBeHidden({ timeout: 30_000 });
    await expect(page.getByText("unsaved=kept")).toBeVisible();
  },
);

/** A game whose install always fails, so its setup waits on someone's decision. */
const failing = (slug: string) =>
  [
    `slug: ${slug}`,
    "name: Smoke Failure",
    "runtime:",
    "  image: registry.example/paper@sha256:fake",
    "  user: { uid: 1000, gid: 1000 }",
    '  cmd: ["java", "-jar", "paper.jar"]',
    "  workingDir: /data",
    "volumes:",
    "  - name: data",
    "    target: /data",
    "install:",
    "  - name: Intentional failure",
    '    shell: { script: "exit 3" }',
  ].join("\n");

test("drops an abandoned setup's warning, and leaves a server once it is deleted", async ({
  page,
  request,
}) => {
  const node = await other(request);
  const slug = `smoke-setup-${Date.now()}`;
  const recipe = await node.call<{ id: string; latestRevision: { id: string } }>(
    "POST",
    "/v1/recipes",
    { slug, name: "Smoke Failure", yaml: failing(slug) },
  );
  const created = await node.call<{ unit: { id: string } }>(
    "POST",
    `/v1/projects/${node.project}/units`,
    {
      name: slug,
      kind: "game",
      recipeRevisionId: recipe.latestRevision.id,
      start: true,
      mounts: [{ target: "/data", create: { name: `${slug}_data`, capBytes: 1024 ** 3 } }],
    },
  );
  const unit = created.unit.id;
  const setup = async () =>
    (await node.call<{ unit: { setup: { state: string } | null } }>("GET", `/v1/units/${unit}`))
      .unit.setup?.state;
  try {
    await expect.poll(setup, { timeout: 20_000 }).toBe("needs_attention");
    await openHome(page);
    await page.goto(`/o/${node.org}/servers/${unit}`);
    const attention = page.getByText("Setup needs attention", { exact: true }).first();
    await expect(attention).toBeVisible();
    await page.getByRole("button", { name: "Resolve", exact: true }).click();
    const info = page.getByRole("dialog", { name: "Setup" });
    await info.getByRole("button", { name: "Abandon", exact: true }).click();
    const confirm = page.getByRole("alertdialog", { name: "Abandon operation?" });
    await confirm.getByRole("button", { name: "Abandon", exact: true }).click();
    await expect(confirm).toBeHidden();
    await info.getByRole("button", { name: "Close" }).first().click();
    // The server's own read is refreshed with the operation's: no reload needed.
    await expect(attention).toBeHidden();
    await page.goto(`/o/${node.org}/servers/${unit}/settings`);
    await page.getByRole("button", { name: "Delete server" }).first().click();
    const removal = page.getByRole("alertdialog", { name: `Delete ${slug}?` });
    const go = removal.getByRole("button", { name: `Delete ${slug}`, exact: true });
    await expect(go).toBeDisabled();
    await removal.getByRole("textbox", { name: `Type ${slug} to confirm` }).fill(slug);
    await go.click();
    // Straight to its project, never through a page for a server that is gone.
    await expect(page).toHaveURL(`/projects/${node.project.slice(-10)}`);
    await expect(page.getByRole("heading", { name: "survival" })).toBeVisible();
  } finally {
    await request.delete(`/v1/units/${unit}`, { headers: { origin: new URL(page.url()).origin } });
    await request.delete(`/v1/recipes/${recipe.id}`, {
      headers: { origin: new URL(page.url()).origin },
    });
  }
});

test("shows a manual backup that committed even when its HTTP reply is lost", async ({
  page,
  request,
  refusals,
}) => {
  const node = await other(request);
  const volumes = await node.call<{ volumes: Array<{ id: string; name: string }> }>(
    "GET",
    `/v1/projects/${node.project}/volumes`,
  );
  const world = volumes.volumes.find((volume) => volume.name === "world")?.id ?? "";
  expect(world).not.toBe("");
  type Listed = { backups: Array<{ id: string; state: string; volume: { id: string } }> };
  const backupsOf = async () =>
    (await node.call<Listed>("GET", `/v1/projects/${node.project}/backups`)).backups.filter(
      (backup) => backup.volume.id === world,
    );
  // Wait out any backup still running from an earlier flow so the volume lock is free.
  await expect
    .poll(async () => (await backupsOf()).every((backup) => backup.state !== "running"), {
      timeout: 20_000,
    })
    .toBe(true);
  const before = await backupsOf();
  const beforeIds = new Set(before.map((backup) => backup.id));
  const backupPath = `/v1/volumes/${world}/backups`;
  refusals.push({ method: "POST", path: backupPath, status: 0 });
  let posts = 0;
  let committedStatus = 0;
  await page.route(`**${backupPath}`, async (route) => {
    if (route.request().method() !== "POST") {
      await route.continue();
      return;
    }
    posts += 1;
    // Forward to the real node so the backup commits, then drop the HTTP reply back to the browser.
    const answer = await route.fetch();
    committedStatus = answer.status();
    await route.abort("failed");
  });
  try {
    await openHome(page);
    await openPaper(page);
    await tab(page, "Backups");
    const backUp = page.getByRole("button", { name: "Back up now", exact: true });
    const rows = page.getByRole("button", { name: /^Backup actions for /u });
    await expect(backUp).toBeVisible();
    if (before.length === 0) await expect(page.getByText("No backups yet")).toBeVisible();
    else await expect(rows).toHaveCount(before.length);
    // The organisation's policies stay in its settings, out of a server's way.
    await expect(page.getByText("Backup policies")).toHaveCount(0);
    await backUp.click();
    // The dropped reply surfaces cleanly without duplicate-submitting or wedging the button.
    await expect(page.getByRole("alert").getByText("Unable to reach the node.")).toBeVisible();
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
    await expect
      .poll(async () => (await backupsOf()).every((backup) => backup.state !== "running"), {
        timeout: 20_000,
      })
      .toBe(true);
    for (const backup of await backupsOf()) {
      if (!beforeIds.has(backup.id)) {
        await node.call("DELETE", `/v1/backups/${backup.id}`);
      }
    }
  }
});

/** Maximum length enforced by `Scalars.Name` (`packages/contract/src/Scalars.ts`). */
const MAX_NAME = 64;
const UNLIMITED = { cpuMillis: null, memoryMiB: null, diskMiB: null };

const maxName = (prefix: string) =>
  `${prefix}-${Date.now().toString(36)}-${"w".repeat(MAX_NAME)}`.slice(0, MAX_NAME);

/**
 * A 238-character hostname, the longest an HTTP domain takes: `_alloco-verify.` in front of it
 * makes the 253 characters DNS allows. Three 63-character labels, then `x….test`.
 */
const maxHostname = () => {
  const label = (fill: string) => `${Date.now().toString(36)}${fill.repeat(63)}`.slice(0, 63);
  return `${label("a")}.${label("b")}.${label("c")}.${"x".repeat(41)}.test`;
};

/** Host port of the max-length server's TCP+UDP pair, clear of the other flows' ranges. */
const PAIR_PORT = 45200;

const orgRoutes = (org: string) => [
  `/o/${org}`,
  `/o/${org}/projects`,
  `/o/${org}/history`,
  `/o/${org}/members`,
  `/o/${org}/roles`,
  `/o/${org}/budget`,
  `/o/${org}/integrations`,
  `/o/${org}/settings`,
  `/o/${org}/shared`,
];

/** Visits every route, waits for its screen to settle, and checks for errors or horizontal overflow. */
const sweep = async (
  page: Page,
  routes: ReadonlyArray<string>,
  problems: ReadonlyArray<string>,
) => {
  for (const route of routes) {
    await page.goto(route, { waitUntil: "domcontentloaded" });
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('[data-slot="spinner"]')).toHaveCount(0, { timeout: 15_000 });
    if (route.endsWith("/console")) {
      await expect(page.getByRole("main").getByText("Connecting", { exact: true })).toHaveCount(0, {
        timeout: 20_000,
      });
    }
    const { scrollWidth, innerWidth } = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    expect(scrollWidth, `${route} overflowed horizontally`).toBeLessThanOrEqual(innerWidth + 1);
    expect(problems, `errors on ${route}`).toEqual([]);
  }
};

test(
  "renders every org route for an empty organisation without errors or overflow",
  { tag: "@mobile" },
  async ({ page, request, problems }) => {
    const node = await other(request);
    const org = await node.call<{ id: string }>("POST", "/v1/orgs", {
      name: `empty-${Date.now().toString(36)}`,
      budget: UNLIMITED,
    });
    try {
      await openHome(page);
      await sweep(page, orgRoutes(org.id), problems);
    } finally {
      await page.goto("about:blank");
      await node.call("DELETE", `/v1/orgs/${org.id}`);
    }
  },
);

test(
  "renders org, project and server routes with max-length names without errors or overflow",
  { tag: "@mobile" },
  async ({ page, request, problems }) => {
    const node = await other(request);
    let orgId: string | undefined;
    let projectId: string | undefined;
    let volumeId: string | undefined;
    let unitId: string | undefined;
    let rangeId: string | undefined;
    try {
      const org = await node.call<{ id: string }>("POST", "/v1/orgs", {
        name: maxName("o"),
        budget: UNLIMITED,
      });
      orgId = org.id;
      const range = await node.call<{ id: string }>("POST", `/v1/orgs/${orgId}/port-ranges`, {
        fromPort: PAIR_PORT,
        toPort: PAIR_PORT + 9,
      });
      rangeId = range.id;
      const project = await node.call<{ id: string }>("POST", `/v1/orgs/${orgId}/projects`, {
        name: maxName("p"),
      });
      projectId = project.id;
      const volume = await node.call<{ id: string }>("POST", `/v1/projects/${projectId}/volumes`, {
        name: maxName("v"),
        capBytes: 1024 ** 3,
        ownerUid: 1000,
        ownerGid: 1000,
      });
      volumeId = volume.id;
      const made = await node.call<{ unit: { id: string }; operationId: string | null }>(
        "POST",
        `/v1/projects/${projectId}/units`,
        {
          name: maxName("s"),
          kind: "app",
          process: {
            image: "registry.example/web:1",
            user: { uid: 1000, gid: 1000 },
            cmd: ["serve", "--port", "8080"],
            console: true,
          },
          mounts: [{ volumeId, target: "/data" }],
          // Web and game at once, so the Domains card offers both kinds and the pair reads as one.
          ports: [
            { containerPort: 8080, protocol: "tcp", http: true },
            { containerPort: 6567, protocol: "tcp", hostPort: PAIR_PORT },
            { containerPort: 6567, protocol: "udp", hostPort: PAIR_PORT },
          ],
          start: true,
        },
      );
      unitId = made.unit.id;
      if (made.operationId !== null) await node.wait(made.operationId);
      const ports = await node.call<{ ports: Array<{ id: string; http: boolean }> }>(
        "GET",
        `/v1/units/${unitId}/ports`,
      );
      await node.call("POST", `/v1/units/${unitId}/domains`, {
        portId: ports.ports.find((port) => port.http)?.id,
        hostname: maxHostname(),
      });
      const backedUp = await node.call<{ operationId: string }>(
        "POST",
        `/v1/volumes/${volumeId}/backups`,
      );
      await node.wait(backedUp.operationId);

      await openHome(page);
      await sweep(
        page,
        [
          "/orgs",
          ...orgRoutes(orgId),
          `/o/${orgId}/projects/${projectId}`,
          `/o/${orgId}/projects/${projectId}/builds`,
          `/o/${orgId}/projects/${projectId}/volumes`,
          `/o/${orgId}/projects/${projectId}/variables`,
          `/o/${orgId}/projects/${projectId}/network`,
          `/o/${orgId}/projects/${projectId}/access`,
          `/o/${orgId}/projects/${projectId}/history`,
          `/o/${orgId}/projects/${projectId}/new`,
          `/o/${orgId}/servers/${unitId}`,
          `/o/${orgId}/servers/${unitId}/console`,
          `/o/${orgId}/servers/${unitId}/files`,
          `/o/${orgId}/servers/${unitId}/backups`,
          `/o/${orgId}/servers/${unitId}/variables`,
          `/o/${orgId}/servers/${unitId}/volumes`,
          `/o/${orgId}/servers/${unitId}/settings`,
          `/o/${orgId}/servers/${unitId}/network`,
          `/o/${orgId}/servers/${unitId}/access`,
          `/o/${orgId}/servers/${unitId}/history`,
        ],
        problems,
      );
    } finally {
      await page.goto("about:blank");
      if (unitId !== undefined) {
        const deleting = await node.call<{ operationId: string }>("DELETE", `/v1/units/${unitId}`);
        await node.wait(deleting.operationId);
      }
      if (volumeId !== undefined) {
        await node.call("DELETE", `/v1/volumes/${volumeId}?deleteBackups=true`);
      }
      if (rangeId !== undefined && orgId !== undefined) {
        await node.call("DELETE", `/v1/orgs/${orgId}/port-ranges/${rangeId}`);
      }
      if (projectId !== undefined) await node.call("DELETE", `/v1/projects/${projectId}`);
      if (orgId !== undefined) await node.call("DELETE", `/v1/orgs/${orgId}`);
    }
  },
);

test("keeps the recipe project picker open when a new project arrives @mobile", async ({
  page,
  request,
}) => {
  const node = await other(request);
  const projects: string[] = [];
  const add = async (name: string) => {
    const project = await node.call<{ id: string }>("POST", `/v1/orgs/${node.org}/projects`, {
      name,
    });
    projects.push(project.id);
  };
  const stamp = Date.now().toString(36);
  const first = `alpha-${stamp}`;
  const second = `bravo-${stamp}`;
  try {
    await add(first);
    await page.goto("/recipes");
    const main = page.getByRole("main");
    await main.getByRole("button", { name: "Deploy Paper", exact: true }).click();
    const item = (name: string) => page.getByRole("menuitem", { name, exact: true });
    await expect(item(first)).toBeVisible();
    await add(second);
    await expect(item(second)).toBeVisible();
    await item(first).click();
    await expect(main.getByRole("heading", { level: 2, name: "Basics" })).toBeVisible();
    await expect(main.getByText(first, { exact: true })).toBeVisible();
  } finally {
    await page.goto("about:blank");
    for (const id of projects) await node.call("DELETE", `/v1/projects/${id}`);
  }
});

test("imports a recipe, inspects its defaults, and deploys a saved revision @mobile", async ({
  page,
  request,
}) => {
  const node = await other(request);
  const stamp = Date.now().toString(36);
  const slug = `relay-${stamp}`;
  const name = `Relay ${stamp}`;
  const yaml = [
    `slug: ${slug}`,
    `name: ${name}`,
    "description: Example game relay",
    "runtime:",
    "  image: registry.example/paper@sha256:fake",
    "  user: { uid: 1000, gid: 1000 }",
    "  cmd: [java, -jar, game.jar]",
    "  workingDir: /data",
    "ports:",
    "  - { name: game, containerPort: 6567 }",
    "  - { name: udp, containerPort: 6567, protocol: udp }",
    "volumes: [{ name: data, target: /data, sizeGiB: 5 }]",
    "install: []",
  ].join("\n");
  await page.goto("/recipes");
  const main = page.getByRole("main");
  await main.getByRole("button", { name: "New recipe" }).click();
  const dialog = page.getByRole("dialog", { name: "New recipe" });
  await dialog
    .getByLabel("Recipe file")
    .setInputFiles({ name: "relay.yaml", mimeType: "application/yaml", buffer: Buffer.from(yaml) });
  const add = dialog.getByRole("button", { name: "Add recipe" });
  await expect(add).toBeEnabled();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Keep editing" }).click();
  const creation = () =>
    page.waitForResponse(
      (response) =>
        response.request().method() === "POST" && response.url().endsWith("/v1/recipes"),
    );
  const created = creation();
  await add.click();
  const { id } = (await (await created).json()) as { id: string };
  try {
    await expect(main.getByRole("heading", { level: 1, name })).toBeVisible();
    await expect(main.getByText("TCP + UDP", { exact: true })).toBeVisible();
    await main.getByRole("tab", { name: "YAML" }).click();
    const editor = main.getByRole("textbox", { name: `YAML of ${name}` });
    await editor.press("Control+End");
    await page.keyboard.insertText("[");
    const save = main.getByRole("button", { name: "Save", exact: true });
    await expect(save).toBeDisabled();
    await expect(main.getByRole("alert")).toBeVisible();
    await editor.press("Backspace");
    await page.keyboard.insertText(" # stable");
    await expect(save).toBeEnabled();
    await main.getByRole("tab", { name: "Revisions" }).click();
    await expect(page).toHaveURL(/\?tab=revisions$/u);
    await expect(main.getByRole("button", { name: `Deploy ${name}` })).toBeDisabled();
    await main.getByRole("tab", { name: /YAML/u }).click();
    await expect(editor).toContainText("stable");
    await save.click();
    await expect(main.getByText("Revision 2", { exact: true })).toBeVisible();
    await main.getByRole("tab", { name: "Revisions" }).click();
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
    const copied = creation();
    await page.getByRole("button", { name: "Create copy" }).click();
    const copy = (await (await copied).json()) as { id: string };
    try {
      await expect(main.getByRole("heading", { level: 1, name: `${name} copy` })).toBeVisible();
      await expect(main.getByText(`${slug}-copy`, { exact: true })).toBeVisible();
    } finally {
      await page.goto("about:blank");
      await node.call("DELETE", `/v1/recipes/${copy.id}`);
    }
    await page.goto("/recipes");
    const search = main.getByRole("textbox", { name: "Search recipes" });
    await search.fill("example game relay");
    await expect(main.getByRole("link", { name, exact: true })).toBeVisible();
    await search.press("Enter");
    await main.getByRole("button", { name: `Deploy ${name}` }).click();
    await expect(main.getByRole("heading", { level: 2, name: "Basics" })).toBeVisible();
    await expect(main.getByText(name, { exact: true })).toBeVisible();
  } finally {
    await node.call("DELETE", `/v1/recipes/${id}`);
  }
});

test("reviews a PostgreSQL preset and resets the new server form @mobile", async ({
  page,
  request,
}) => {
  const node = await other(request);
  await openHome(page);
  await page.goto(`/o/${node.org}/projects/${node.project}/new`);
  const main = page.getByRole("main");
  const next = main.getByRole("button", { name: "Next", exact: true });
  const filter = main.getByLabel("Find a source");
  await filter.fill("not-a-source");
  await expect(main.getByText("No matching sources")).toBeVisible();
  await expect(next).toHaveCount(0);
  await filter.fill("postgres:18");
  await main.getByRole("button", { name: /^PostgreSQL/u }).press("Enter");
  await expect(main.getByRole("heading", { name: "Basics", level: 2 })).toBeFocused();
  await expect(main.getByLabel("Name", { exact: true })).toHaveValue("postgres");
  await next.click();
  await expect(main.getByLabel("Volume name", { exact: true })).toHaveValue("postgres_data");
  await next.click();
  const password = main.getByLabel("Value of POSTGRES_PASSWORD", { exact: true });
  const generated = await password.inputValue();
  expect(generated).not.toBe("");
  await expect(password).toHaveAttribute("type", "password");
  const variables = main.getByRole("list", { name: "Environment variables" });
  await variables.getByRole("checkbox", { name: "Secret" }).first().click();
  await variables.getByRole("button", { name: "Show POSTGRES_USER" }).click();
  await variables.getByRole("button", { name: "Remove variable POSTGRES_USER" }).click();
  await expect(password).toHaveAttribute("type", "password");
  await next.click();
  await expect(main.getByRole("heading", { name: "Review" })).toBeFocused();
  await expect(main.getByText("POSTGRES_PASSWORD=(secret)")).toBeVisible();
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
});

test(
  "creates a game server through the quick path, its port published",
  { tag: "@mobile" },
  async ({ page, request, isMobile }) => {
    const node = await other(request);
    const stamp = Date.now().toString(36);
    const slug = `smoke-quick-${stamp}`;
    const name = `quick-${stamp}`;
    const recipe = await node.call<{ id: string }>("POST", "/v1/recipes", {
      slug,
      name: `Quick ${stamp}`,
      yaml: [
        `slug: ${slug}`,
        `name: Quick ${stamp}`,
        "runtime:",
        "  image: registry.example/paper@sha256:fake",
        "  user: { uid: 1000, gid: 1000 }",
        '  cmd: ["java", "-jar", "paper.jar"]',
        "  workingDir: /data",
        "  console: true",
        "limits: { cpuMillis: 500, memoryMiB: 512 }",
        "ports:",
        "  - { name: game, containerPort: 25565 }",
        "volumes:",
        "  - { name: data, target: /data, sizeGiB: 1 }",
        "variables:",
        "  ACCEPT_EULA:",
        "    description: Accept the EULA.",
        "    type: boolean",
        "    required: true",
        '  SLOTS: { type: integer, min: 1, max: 20, default: "10" }',
        "install:",
        "  - name: Download",
        '    shell: { script: "echo downloading" }',
      ].join("\n"),
    });
    const range = await node.call<{ id: string }>("POST", `/v1/orgs/${node.org}/port-ranges`, {
      fromPort: 45000,
      toPort: 45009,
    });
    try {
      await openHome(page);
      const path = `/o/${node.org}/projects/${node.project}/new`;
      const next = page.getByRole("button", { name: "Next", exact: true });
      if (isMobile) {
        // A visible recipe must not seed its default port before the allocations arrive.
        const ports = Promise.withResolvers<void>();
        await page.route(
          `**/v1/orgs/${node.org}`,
          async (route) => {
            await ports.promise;
            await route.continue();
          },
          { times: 1 },
        );
        await page.goto(path);
        const choice = page.getByRole("button", { name: new RegExp(`Quick ${stamp}`, "u") });
        try {
          await expect(choice).toBeDisabled();
        } finally {
          ports.resolve();
        }
        await choice.click();
      } else {
        const ready = Promise.withResolvers<void>();
        await page.route(
          "**/v1/recipes?*",
          async (route) => {
            await ready.promise;
            await route.continue();
          },
          { times: 1 },
        );
        await page.goto(`${path}?recipe=${recipe.id}`);
        await expect(page.getByText("Loading source…")).toBeVisible();
        await expect(page.getByLabel("Image", { exact: true })).toHaveCount(0);
        ready.resolve();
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
      await expect(page.getByText(/^25565\/tcp, public port 4500\d$/u)).toBeVisible();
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
        `/v1/projects/${node.project}/units`,
      );
      const server = listed.units.find((unit) => unit.name === name);
      await page.goto(`/o/${node.org}/servers/${server?.id ?? ""}/variables`);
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
        `/v1/units/${server?.id ?? ""}/variables`,
      );
      expect(vars.variables.find((each) => each.key === "SLOTS")?.value).toBe("12");
    } finally {
      await page.goto("about:blank");
      const units = await node.call<{ units: Array<{ id: string; name: string }> }>(
        "GET",
        `/v1/projects/${node.project}/units`,
      );
      const made = units.units.find((unit) => unit.name === name);
      if (made !== undefined) {
        const deleting = await node.call<{ operationId: string }>("DELETE", `/v1/units/${made.id}`);
        await node.wait(deleting.operationId);
      }
      const volumes = await node.call<{ volumes: Array<{ id: string; name: string }> }>(
        "GET",
        `/v1/projects/${node.project}/volumes`,
      );
      const data = volumes.volumes.find((volume) => volume.name === `${name}_data`);
      if (data !== undefined)
        await node.call("DELETE", `/v1/volumes/${data.id}?deleteBackups=true`);
      await node.call("DELETE", `/v1/recipes/${recipe.id}`);
      await node.call("DELETE", `/v1/orgs/${node.org}/port-ranges/${range.id}`);
    }
  },
);

test(
  "filters activity by project, server and event type and opens runs separately",
  { tag: "@mobile" },
  async ({ page, request }) => {
    const node = await other(request);
    await openHome(page);
    await page.goto(`/o/${node.org}/history`);
    const main = page.getByRole("main");
    const filters = main.getByRole("button", { name: /^Filters/u });
    const grouping = main.getByRole("checkbox", { name: "Group related events" });
    const search = main.getByRole("textbox", { name: "Search activity" });
    await expect(filters).toHaveAttribute("aria-expanded", "false");
    await expect(main.getByRole("button", { name: /^(Summary|All events)$/u })).toHaveCount(0);
    const searchBox = main.locator('[data-slot="input-group"]').filter({
      has: page.getByRole("textbox", { name: "Search activity" }),
    });
    const bounds = await filters.boundingBox();
    expect(await searchBox.boundingBox()).toMatchObject({ y: bounds?.y, height: bounds?.height });
    await filters.click();
    await expect(grouping).toBeChecked();
    const choose = async (label: string, option: string) => {
      await main.getByRole("combobox", { name: label, exact: true }).click();
      await page.getByRole("option", { name: option, exact: true }).click();
    };
    await choose("Project", "survival");
    await choose("Server", "paper");
    await choose("Event type", "Server lifecycle");
    const match = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return (
        url.pathname === "/v1/history" &&
        url.searchParams.get("scope") === `unit:${node.paper}` &&
        url.searchParams.get("category") === "servers" &&
        url.searchParams.get("search") === "paper"
      );
    });
    await search.fill("paper");
    expect((await match).ok()).toBe(true);
    await expect(main.locator("ol li").first()).toContainText("paper");
    await grouping.click();
    await expect(grouping).not.toBeChecked();
    await filters.click();
    await expect(grouping).toBeHidden();
    await expect(filters).toHaveAccessibleName("Filters (4)");
    await expect(search).toHaveValue("paper");
    await filters.click();
    await expect(grouping).not.toBeChecked();
    await search.fill("no-such-event-in-this-history");
    await main.getByRole("button", { name: "Clear filters" }).click();
    await expect(grouping).toBeChecked();
    await expect(filters).toHaveAccessibleName("Filters");
    await expect(search).toHaveValue("");
    await expect(main.getByRole("combobox", { name: "Project", exact: true })).toContainText(
      "All projects",
    );
    await expect(main.getByRole("combobox", { name: "Server", exact: true })).toContainText(
      "All servers",
    );
    await page.goto(`/o/${node.org}/servers/${node.paper}/history`);
    await filters.click();
    await grouping.click();
    await filters.click();
    await main.getByRole("button", { name: "Runs", exact: true }).click();
    await expect(
      main.getByRole("list", { name: "Run history" }).or(main.getByText("No runs yet")),
    ).toBeVisible();
    await main.getByRole("button", { name: "Back to activity" }).click();
    await expect(search).toBeVisible();
    await expect(filters).toHaveAccessibleName("Filters (1)");
    await filters.click();
    await expect(grouping).not.toBeChecked();
    await main.getByRole("button", { name: "Reset filters" }).click();
    await expect(grouping).toBeChecked();
    await page.goto(`/o/${node.org}/projects/${node.project}/history`);
    const operations = main.getByRole("button", { name: "Operations", exact: true });
    await operations.press("Enter");
    const back = main.getByRole("button", { name: "Back to activity" });
    await expect(back).toBeFocused();
    await expect(main.getByRole("combobox", { name: "Operation status" })).toBeVisible();
    await back.press("Enter");
    await expect(operations).toBeFocused();
    await expect(search).toBeVisible();
  },
);

test(
  "creates one invite for two servers without granting the project",
  { tag: "@mobile" },
  async ({ page, request }) => {
    const node = await other(request);
    await openHome(page);
    await page.goto(`/o/${node.org}/members`);
    await page.getByRole("main").getByRole("button", { name: "Invite", exact: true }).click();
    const form = page.getByRole("dialog", { name: "Create invite link" });
    await form.getByText("Projects & servers", { exact: true }).click();
    const submit = form.getByRole("button", { name: "Create invite link", exact: true });
    const width = () => submit.evaluate((el) => el.clientWidth);
    // Disabled submit has a tooltip wrapper. The phone footer must keep the same width when it goes away.
    await expect(submit).toHaveAttribute("aria-disabled", "true");
    const blockedWidth = await width();
    if (compact(page)) {
      const field = form.getByRole("combobox").first();
      expect(blockedWidth).toBe(await field.evaluate((el) => el.clientWidth));
    }
    for (const server of ["paper", "lobby"]) {
      await form.getByRole("checkbox", { name: `survival › ${server}` }).click();
    }
    const response = page.waitForResponse(
      (res) => pathOf(res.url()) === "/v1/invites" && res.request().method() === "POST",
    );
    await expect(submit).toBeEnabled();
    expect(await width()).toBe(blockedWidth);
    await submit.click();
    const { invite }: components["schemas"]["InviteCreated"] = await (await response).json();
    expect(invite.scope).toBe(`unit:${node.paper}`);
    expect(invite.additionalScopes).toEqual([expect.stringMatching(/^unit:/u)]);
    const created = page.getByRole("dialog", { name: "Invite link created" });
    await expect(created).toContainText("survival › paper");
    await expect(created).toContainText("survival › lobby");
    await created.getByRole("button", { name: "Done" }).click();
  },
);

test(
  "creates and withdraws a Viewer invite for one server",
  { tag: "@mobile" },
  async ({ page, request }) => {
    const node = await other(request);
    await openHome(page);
    await page.goto(`/o/${node.org}/servers/${node.paper}/access`);
    const main = page.getByRole("main");
    await main.getByRole("button", { name: "Invite", exact: true }).click();
    const form = page.getByRole("dialog", { name: "Create invite link" });
    await expect(form.getByLabel("Role", { exact: true })).toContainText("Viewer");
    await form.getByText("Permissions", { exact: true }).click();
    await expect(form.getByText("Browse and download files", { exact: true })).toBeVisible();
    const response = page.waitForResponse(
      (res) => pathOf(res.url()) === "/v1/invites" && res.request().method() === "POST",
    );
    await form.getByRole("button", { name: "Create invite link", exact: true }).click();
    const { invite }: components["schemas"]["InviteCreated"] = await (await response).json();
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
    const withdraw = link.getByRole("button", { name: "Withdraw" });
    await withdraw.click();
    const confirm = page.getByRole("alertdialog", { name: "Withdraw invite?" });
    await confirm.getByRole("button", { name: "Cancel" }).click();
    await expect(link).toBeVisible();
    await withdraw.click();
    await confirm.getByRole("button", { name: "Withdraw" }).click();
    await expect(link).toBeHidden();
    const history = await node.call<components["schemas"]["InviteList"]>(
      "GET",
      `/v1/orgs/${node.org}/invites`,
    );
    expect(history.invites.find(({ id }) => id === invite.id)?.state).toBe("withdrawn");
  },
);

const joinServer = async (
  page: Page,
  request: APIRequestContext,
  roleName: "Operator" | "Owner",
) => {
  const node = await other(request);
  await page.context().clearCookies();
  const roles = await node.call<{ roles: Array<{ id: string; name: string }> }>(
    "GET",
    `/v1/orgs/${node.org}/roles`,
  );
  const role = roles.roles.find((each) => each.name === roleName)?.id ?? "";
  const invite = await node.call<{ code: string }>("POST", "/v1/invites", {
    scope: `unit:${node.paper}`,
    roleId: role,
  });
  const password = "friend-password-123";
  await page.goto(`/invite?code=${encodeURIComponent(invite.code)}`);
  await page.getByLabel("Username").fill(`friend-${Date.now().toString(36)}`);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByLabel("Confirm password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Create account and join", exact: true }).click();
  return node;
};

test("lets a server owner withdraw a link without access to the organisation invite list", async ({
  page,
  request,
}) => {
  const node = await joinServer(page, request, "Owner");
  await tab(page, "Access");
  const main = page.getByRole("main");
  await expect(main.getByRole("link", { name: "Manage organisation members" })).toHaveCount(0);
  await main
    .getByRole("button", { name: "View Owner permissions on this server", exact: true })
    .click();
  const permissions = page.getByRole("dialog", { name: "Owner permissions" });
  await expect(permissions).toContainText("Browse, download and edit files");
  await expect(permissions).not.toContainText("backups");
  await page.keyboard.press("Escape");
  await main.getByRole("button", { name: "Invite", exact: true }).click();
  const response = page.waitForResponse(
    (res) => pathOf(res.url()) === "/v1/invites" && res.request().method() === "POST",
  );
  await page
    .getByRole("dialog", { name: "Create invite link" })
    .getByRole("button", { name: "Create invite link", exact: true })
    .click();
  const { invite }: components["schemas"]["InviteCreated"] = await (await response).json();
  const created = page.getByRole("dialog", { name: "Invite link created" });
  await expect(created.getByText(/can’t view the organisation/u)).toBeVisible();
  await created.getByRole("button", { name: "Withdraw" }).click();
  await page
    .getByRole("alertdialog", { name: "Withdraw invite?" })
    .getByRole("button", { name: "Withdraw" })
    .click();
  await expect(page.getByRole("alertdialog")).toBeHidden();
  const history = await node.call<components["schemas"]["InviteList"]>(
    "GET",
    `/v1/orgs/${node.org}/invites`,
  );
  expect(history.invites.find(({ id }) => id === invite.id)?.state).toBe("withdrawn");
});

test("lands a friend invited to one server on that server", async ({ page, request }) => {
  const node = await joinServer(page, request, "Operator");
  await expect(page).toHaveURL(`/servers/${node.paper.slice(-10)}`);
  await expect(page.getByRole("heading", { name: "paper", level: 1 })).toBeVisible();
});

test("runs only the recipes a node admin allows an organisation", async ({ page, request }) => {
  const node = await other(request);
  const stamp = Date.now().toString(36);
  const slug = `smoke-allowed-${stamp}`;
  const allowed = `Allowed ${stamp}`;
  const recipe = await node.call<{ id: string }>("POST", "/v1/recipes", {
    slug,
    name: allowed,
    yaml: [
      `slug: ${slug}`,
      `name: ${allowed}`,
      "runtime:",
      "  image: registry.example/paper@sha256:fake",
      "  user: { uid: 1000, gid: 1000 }",
      '  cmd: ["java", "-jar", "paper.jar"]',
      "  workingDir: /data",
      "volumes:",
      "  - { name: data, target: /data, sizeGiB: 1 }",
      "install:",
      "  - name: Download",
      '    shell: { script: "echo downloading" }',
    ].join("\n"),
  });
  // Its own organisation, so a policy left behind by a failure never reaches the other flows.
  const org = await node.call<{ id: string }>("POST", "/v1/orgs", {
    name: `recipes-${stamp}`,
    budget: UNLIMITED,
  });
  const project = await node.call<{ id: string }>("POST", `/v1/orgs/${org.id}/projects`, {
    name: "lobby",
  });
  try {
    await openHome(page);
    await page.goto(`/o/${org.id}/settings`);
    await page.getByRole("button", { name: "Edit recipes", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Edit recipes" });
    await dialog.locator("label").filter({ hasText: "Only run recipes" }).click();
    await dialog.getByRole("button", { name: "Chosen recipes", exact: true }).click();
    // Choosing starts from every recipe on the node: untick them all, then tick the one allowed.
    const list = dialog.getByRole("list", { name: "Recipes", exact: true });
    const ticked = list.getByRole("checkbox", { checked: true });
    await expect(ticked).not.toHaveCount(0);
    for (let left = await ticked.count(); left > 0; left -= 1) await ticked.first().click();
    await expect(dialog.getByText(/^None allowed: nobody can create a server/u)).toBeVisible();
    await list.locator("label").filter({ hasText: allowed }).click();
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByRole("main").getByText(allowed, { exact: true })).toBeVisible();

    await page.goto(`/o/${org.id}/projects/${project.id}/new`);
    await expect(page.getByRole("heading", { name: "New server", level: 1 })).toBeVisible();
    await expect(page.getByText("This organisation only runs recipes")).toBeVisible();
    await expect(page.getByRole("button", { name: new RegExp(`^${allowed}`, "u") })).toBeVisible();
    await expect(page.getByRole("button", { name: /^Paper/u })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /^Custom image/u })).toHaveCount(0);
    await expect(page.getByRole("group", { name: "Apps and services" })).toHaveCount(0);
    await expect(page.getByRole("group", { name: "Git builds" })).toHaveCount(0);
  } finally {
    await page.goto("about:blank");
    await node.call("DELETE", `/v1/projects/${project.id}`);
    await node.call("DELETE", `/v1/orgs/${org.id}`);
    await node.call("DELETE", `/v1/recipes/${recipe.id}`);
  }
});

test("lets a friend invited as Host run a recipe server, and offers them nothing else", async ({
  page,
  request,
}) => {
  const node = await other(request);
  await page.context().clearCookies();
  const roles = await node.call<{ roles: Array<{ id: string; name: string }> }>(
    "GET",
    `/v1/orgs/${node.org}/roles`,
  );
  const host = roles.roles.find((each) => each.name === "Host")?.id ?? "";
  const invite = await node.call<{ code: string }>("POST", "/v1/invites", {
    scope: `project:${node.project}`,
    roleId: host,
  });
  const stamp = Date.now().toString(36);
  const name = `hosted-${stamp}`;
  const password = "friend-password-123";
  try {
    await page.goto(`/invite?code=${encodeURIComponent(invite.code)}`);
    await expect(page.getByText("Host", { exact: true })).toBeVisible();
    await page.getByLabel("Username").fill(`host-${stamp}`);
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByLabel("Confirm password", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Create account and join", exact: true }).click();
    await expect(page).toHaveURL(`/projects/${node.project.slice(-10)}`);
    await expect(page.getByRole("heading", { name: "survival", level: 1 })).toBeVisible();
    await page.getByRole("button", { name: "New server", exact: true }).first().click();
    await expect(page.getByRole("heading", { name: "New server", level: 1 })).toBeVisible();
    await expect(page.getByText("From a recipe", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: /^Custom image/u })).toHaveCount(0);
    await expect(page.getByRole("group", { name: "Apps and services" })).toHaveCount(0);
    await expect(page.getByRole("group", { name: "Git builds" })).toHaveCount(0);
    const next = page.getByRole("button", { name: "Next", exact: true });
    await page.getByRole("button", { name: /^Paper/u }).click();
    await page.getByLabel("Name", { exact: true }).fill(name);
    await next.click();
    await page.getByRole("button", { name: "Create server", exact: true }).click();
    await page.getByRole("button", { name: "Open server", exact: true }).click();
    await expect(page.getByRole("heading", { name, level: 1 })).toBeVisible();
  } finally {
    await page.goto("about:blank");
    const units = await node.call<{ units: Array<{ id: string; name: string }> }>(
      "GET",
      `/v1/projects/${node.project}/units`,
    );
    const made = units.units.find((unit) => unit.name === name);
    if (made !== undefined) {
      const deleting = await node.call<{ operationId: string }>("DELETE", `/v1/units/${made.id}`);
      await node.wait(deleting.operationId);
    }
    const volumes = await node.call<{ volumes: Array<{ id: string; name: string }> }>(
      "GET",
      `/v1/projects/${node.project}/volumes`,
    );
    const world = volumes.volumes.find((volume) => volume.name === `${name}_world`);
    if (world !== undefined) {
      await node.call("DELETE", `/v1/volumes/${world.id}?deleteBackups=true`);
    }
  }
});

test("checks for an alloco release on Node › System, and follows the update it starts", async ({
  page,
  refusals,
}) => {
  // The fake node answers ready; a 503 would only say it is not yet, and the card shows its version.
  refusals.push({ method: "GET", path: "/v1/readyz", status: 503 });
  await openHome(page);
  await page.goto("/node/system");
  const card = page
    .locator('[data-slot="card"]')
    .filter({ has: page.getByRole("heading", { name: "Updates", exact: true }) });
  await expect(card.getByText("Running version")).toBeVisible();
  await expect(card.getByText("Updating from the panel is off.")).toHaveCount(0);

  const check = card.getByRole("button", { name: "Check for updates", exact: true });
  await check.click();
  await expect(card.getByText("Update available", { exact: true })).toBeVisible();
  const update = card.getByRole("button", { name: /^Update to \d/u });
  await expect(update).toBeVisible();
  const version = ((await update.textContent()) ?? "").replace("Update to", "").trim();
  expect(version).not.toBe("");

  await update.click();
  const confirm = page.getByRole("alertdialog", { name: `Update alloco to ${version}?` });
  await expect(confirm).toContainText("15 to 60 seconds");
  await expect(confirm).toContainText("on its own");
  await confirm.getByRole("button", { name: `Update to ${version}`, exact: true }).click();
  await expect(confirm).toBeHidden();

  // The fake updater records the update running, then done a few seconds later.
  const followed = card.getByRole("status");
  await expect(followed).toContainText("The panel reconnects once alloco answers again.");
  await expect(check).toBeDisabled();
  await expect(followed).toContainText(`Updated to ${version}.`, { timeout: 20_000 });
  await expect(card.getByText("Updated", { exact: true })).toBeVisible();
  await expect(check).toBeEnabled();
});

type Node = Awaited<ReturnType<typeof other>>;

/**
 * A Cloudflare integration for `zone`. The fake node's in-memory Cloudflare
 * (`gateway/FakeCloudflareDns.ts`) knows every zone and admits every token.
 */
const cloudflareFor = (node: Node, zone: string) =>
  node.call<{ id: string }>("POST", `/v1/orgs/${node.org}/integrations`, {
    name: `Smoke ${zone}`,
    kind: "cloudflare",
    address: zone,
    credential: "smoke-token",
  });

/** Removes an integration once alloco has deleted the records it kept through it. */
const dropIntegration = async (node: Node, id: string) => {
  await expect
    .poll(() => node.status("DELETE", `/v1/orgs/${node.org}/integrations/${id}`), {
      timeout: 20_000,
    })
    .toBe(204);
};

const GAME_PORT = 45100;

/** A stopped server whose TCP port is published on `GAME_PORT`, and how to take it down again. */
const gameServer = async (node: Node, stamp: string) => {
  const range = await node.call<{ id: string }>("POST", `/v1/orgs/${node.org}/port-ranges`, {
    fromPort: GAME_PORT,
    toPort: GAME_PORT + 9,
  });
  const made = await node.call<{ unit: { id: string }; operationId: string | null }>(
    "POST",
    `/v1/projects/${node.project}/units`,
    {
      name: `named-${stamp}`,
      kind: "app",
      process: {
        image: "registry.example/web:1",
        user: { uid: 1000, gid: 1000 },
        cmd: ["serve"],
      },
      ports: [{ containerPort: 25565, protocol: "tcp", hostPort: GAME_PORT }],
      start: false,
    },
  );
  if (made.operationId !== null) await node.wait(made.operationId);
  return {
    unit: made.unit.id,
    remove: async () => {
      const deleting = await node.call<{ operationId: string }>(
        "DELETE",
        `/v1/units/${made.unit.id}`,
      );
      await node.wait(deleting.operationId);
      await node.call("DELETE", `/v1/orgs/${node.org}/port-ranges/${range.id}`);
    },
  };
};

test("claims a domain whose DNS records alloco keeps at Cloudflare @mobile", async ({
  page,
  request,
  isMobile,
}) => {
  const node = await other(request);
  const zone = `smoke-${Date.now().toString(36)}.test`;
  const hostname = `${"website".repeat(8)}.${zone}`;
  const integration = await cloudflareFor(node, zone);
  const units = await node.call<{ units: Array<{ id: string; name: string }> }>(
    "GET",
    `/v1/projects/${node.project}/units`,
  );
  const map = units.units.find((unit) => unit.name === "map")?.id ?? "";
  try {
    await openHome(page);
    await page.goto(`/o/${node.org}/servers/${map}/network`);
    const port = page.getByRole("row").filter({
      has: page.getByRole("button", { name: "Actions for 8080/tcp" }),
    });
    const privateLabel = port.getByText("Private", { exact: true });
    await expect(privateLabel).toBeVisible();
    if (isMobile) await privateLabel.tap();
    else await privateLabel.focus();
    await expect(page.getByRole("tooltip")).toContainText("servers in this project");
    await page.keyboard.press("Escape");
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
    const row = page.getByRole("row").filter({ hasText: hostname }).first();
    await expect(row).toContainText("Synced", { timeout: 20_000 });
    const linked = port.getByRole("button", { name: "1 domain", exact: true });
    await expect(linked).toBeVisible();
    await expect(linked).toHaveAccessibleDescription("Public access");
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
    if (compact(page)) {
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
    }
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
      `/v1/units/${map}/domains`,
    );
    for (const domain of claimed.domains.filter((each) => each.hostname === hostname)) {
      await node.call("DELETE", `/v1/units/${map}/domains/${domain.id}`);
    }
    await dropIntegration(node, integration.id);
  }
});

test("confirms the domains released when removing a port", async ({ page, request, refusals }) => {
  const node = await other(request);
  const unit = `/v1/units/${node.paper}`;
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
    await openHome(page);
    await openPaper(page);
    await tab(page, "Network");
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
    await page.route(
      `**${unit}/domains`,
      (route) => route.fulfill({ status: 403, json: { title: "Access denied" } }),
      { times: 1 },
    );
    await ask();
    const confirm = dialog.getByRole("button", { name: "Remove port" });
    await expect(dialog.getByRole("alert")).toContainText("Could not check the port");
    await expect(confirm).toBeDisabled();
    await dialog.getByRole("button", { name: "Try again" }).click();
    await expect(dialog).toContainText(hostname);
    await confirm.click();
    await expect(actions).toHaveCount(0);
    expect(sent).toHaveLength(1);
    const { domains } = await node.call<components["schemas"]["DomainList"]>(
      "GET",
      `${unit}/domains`,
    );
    expect(domains.some((domain) => domain.hostname === hostname)).toBe(false);
  } finally {
    await page.goto("about:blank");
    const { ports } = await node.call<components["schemas"]["PortList"]>("GET", `${unit}/ports`);
    if (ports.some((each) => each.id === port.id)) await node.call("DELETE", path);
  }
});

test("names a published game port through Cloudflare, shows it as its address, then releases it @mobile", async ({
  page,
  request,
}) => {
  const node = await other(request);
  const stamp = Date.now().toString(36);
  const zone = `smoke-${stamp}.test`;
  const hostname = `play.${zone}`;
  const integration = await cloudflareFor(node, zone);
  const server = await gameServer(node, stamp);
  const named = page.getByRole("button", { name: `Copy ${hostname}:${GAME_PORT}, public port` });
  try {
    await openHome(page);
    await page.goto(`/o/${node.org}/servers/${server.unit}/network`);
    const claim = page.getByRole("button", { name: "Claim domain", exact: true });
    await claim.click();
    const dialog = page.getByRole("dialog", { name: "Claim domain" });
    await expect(dialog.getByLabel("Port", { exact: true })).toContainText(
      `25565/tcp, public port ${GAME_PORT}`,
    );
    await dialog.getByLabel("Hostname", { exact: true }).fill(hostname);
    await expect(dialog.getByLabel("Cloudflare integration", { exact: true })).toContainText(zone);
    await dialog.getByRole("button", { name: "Claim", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    const row = page.getByRole("row").filter({ hasText: hostname }).first();
    await expect(row).toContainText(`Direct (${GAME_PORT})`);
    await expect(row).toContainText("DNS only");
    await expect(
      row.getByRole("button", { name: `Copy ${hostname}:${GAME_PORT}, public port` }),
    ).toBeVisible();
    await row.getByRole("button", { name: `Details for ${hostname}` }).click();
    await expect(page.getByText("Expected DNS records")).toBeVisible();
    await expect(row).toContainText("Synced", { timeout: 20_000 });
    // One integration holds the zone, and a direct domain takes nothing else: nothing to edit.
    await row.getByRole("button", { name: `Actions for ${hostname}` }).click();
    await expect(page.getByRole("menuitem", { name: "Release domain…" })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "Edit domain…" })).toHaveCount(0);
    await page.keyboard.press("Escape");

    await tab(page, "Overview");
    await expect(named.first()).toBeVisible();

    await tab(page, "Network");
    await row.getByRole("button", { name: `Actions for ${hostname}` }).click();
    await page.getByRole("menuitem", { name: "Release domain…" }).click();
    const confirmation = page.getByRole("alertdialog");
    await confirmation.getByRole("button", { name: "Cancel" }).click();
    await expect(row).toBeVisible();
    await row.getByRole("button", { name: `Actions for ${hostname}` }).click();
    await page.getByRole("menuitem", { name: "Release domain…" }).click();
    await confirmation.getByRole("button", { name: "Release domain" }).click();
    await expect(page.getByRole("row").filter({ hasText: hostname })).toHaveCount(0);
    await expect(claim).toBeFocused();
    await expect(named).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: `Copy 203.0.113.7:${GAME_PORT}, public port` }).first(),
    ).toBeVisible();
  } finally {
    await page.goto("about:blank");
    await server.remove();
    await dropIntegration(node, integration.id);
  }
});

test("shows the records to add by hand for a game port's domain without an integration", async ({
  page,
  request,
}) => {
  const node = await other(request);
  const stamp = Date.now().toString(36);
  const hostname = `play.smoke-${stamp}.test`;
  const server = await gameServer(node, stamp);
  const sent: Array<string> = [];
  page.on("request", (each) => {
    if (each.method() === "POST" && pathOf(each.url()).endsWith("/domains")) sent.push(each.url());
  });
  try {
    await openHome(page);
    await page.goto(`/o/${node.org}/servers/${server.unit}/network`);
    await page.getByRole("button", { name: "Claim domain", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Claim domain" });
    await expect(dialog.getByText(/has no Cloudflare integration/u)).toBeVisible();
    await dialog.getByLabel("Hostname", { exact: true }).fill(hostname);
    await expect(dialog.getByText(`${hostname}:${GAME_PORT}`, { exact: true })).toBeVisible();
    await expect(dialog.getByText("203.0.113.7", { exact: true })).toBeVisible();
    await expect(dialog.getByText("2001:db8::7", { exact: true })).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Copy A record name" })).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Claim", exact: true })).toHaveCount(0);
    await dialog.getByRole("button", { name: "Done", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    const domains = page.getByRole("button", { name: "Domains", exact: true });
    await expect(domains).toHaveAttribute("aria-expanded", "false");
    await domains.click();
    await expect(domains).toHaveAttribute("aria-expanded", "true");
    await expect(page.getByText("No domains yet", { exact: true })).toBeVisible();
    expect(sent).toEqual([]);
  } finally {
    await page.goto("about:blank");
    await server.remove();
  }
});

test("selects startup dependencies without leaving the network step @mobile", async ({
  page,
  request,
}) => {
  const node = await other(request);
  await openHome(page);
  await page.goto(`/o/${node.org}/projects/${node.project}/new`);
  await page
    .getByRole("button", { name: /^Nginx/iu })
    .first()
    .click();
  const next = page.getByRole("button", { name: "Next", exact: true });
  await page.getByLabel("Name", { exact: true }).fill("startup-test");
  await next.click();
  await next.click();
  const pick = page.getByRole("button", { name: "Choose servers to wait for" });
  await pick.click();
  const dialog = page.getByRole("dialog", { name: "Wait for" });
  await dialog.getByRole("searchbox").fill("LOBBY");
  await dialog.getByRole("checkbox", { name: "lobby", exact: true }).click();
  await dialog.getByRole("button", { name: "Done" }).click();
  const remove = page.getByRole("button", { name: "Remove survival / lobby" });
  await expect(remove).toBeVisible();
  await pick.click();
  await expect(dialog.getByRole("checkbox", { name: "lobby", exact: true })).toBeChecked();
  await page.keyboard.press("Escape");
  await remove.click();
  await expect(remove).toHaveCount(0);
});

test("keeps a single port separate from the range draft @mobile", async ({ page, request }) => {
  const node = await other(request);
  await openHome(page);
  await page.goto(`/o/${node.org}/budget`);
  await page.getByRole("button", { name: "Add ports" }).click();
  const dialog = page.getByRole("dialog", { name: "Add public ports" });
  const port = dialog.getByLabel("Port", { exact: true });
  await port.fill("25565");
  await dialog.getByRole("button", { name: "Range", exact: true }).click();
  const submit = dialog.getByRole("button", { name: "Add range" });
  await expect(submit).toBeDisabled();
  await dialog.getByLabel("End port", { exact: true }).fill("25564");
  await expect(submit).toBeDisabled();
  await dialog.getByLabel("End port", { exact: true }).fill("25580");
  await expect(submit).toBeEnabled();
  await dialog.getByRole("button", { name: "Single port" }).click();
  await expect(port).toHaveValue("25565");
  await expect(dialog.getByRole("spinbutton")).toHaveCount(1);
  await expect(dialog.getByRole("button", { name: "Add port", exact: true })).toBeEnabled();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Edit ports" }).click();
  await page.getByRole("button", { name: "Add single port" }).click();
  const added = page.getByRole("list", { name: "Port range draft" }).getByRole("listitem").last();
  await expect(added.getByRole("spinbutton").first()).toBeFocused();
  await expect(added.getByRole("spinbutton").last()).toHaveValue("");
  await expect(added).toContainText("1 port");
});

test("focuses a form dialog's first field and returns focus to its opener on close", async ({
  page,
  request,
}) => {
  const node = await other(request);
  await openHome(page);
  await page.goto(`/o/${node.org}/integrations`);
  const add = page.getByRole("button", { name: "Add Cloudflare DNS", exact: true });
  await add.click();
  const dialog = page.getByRole("dialog", { name: "Add integration" });
  await expect(dialog.getByLabel("Name", { exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(add).toBeFocused();

  await page.goto("/node/system");
  const card = page
    .locator('[data-slot="card"]')
    .filter({ has: page.getByRole("heading", { name: "Docker Hub", exact: true }) });
  const edit = card.getByRole("button", { name: /^(Add account|Edit)$/u });
  await edit.click();
  const account = page.getByRole("dialog", { name: /Docker Hub account$/u });
  await expect(account.getByLabel("Username", { exact: true })).toBeFocused();
  // A spaced token is refused inline, not only on the disabled button's tooltip touch never shows.
  await account.getByLabel(/^(New )?access token$/iu).fill("dckr pat");
  await expect(account.getByRole("alert")).toHaveText("The access token cannot contain spaces.");
  await account.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(account).toBeHidden();
  await expect(edit).toBeFocused();
});

test("adds a Git integration that builds fetch private repositories with", async ({
  page,
  request,
}) => {
  const node = await other(request);
  const name = `Repos ${Date.now().toString(36)}`;
  try {
    await openHome(page);
    await page.goto(`/o/${node.org}/integrations`);
    await page.getByRole("button", { name: "Add Git", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Add integration" });
    await expect(dialog.getByLabel("Type", { exact: true })).toContainText("Git");
    await dialog.getByLabel("Name", { exact: true }).fill(name);
    await dialog.getByLabel("Address", { exact: true }).fill("https://github.com/acme");
    await dialog.getByLabel("Access token", { exact: true }).fill("ghp_smoke");
    await dialog.getByRole("button", { name: "Add integration", exact: true }).click();
    await expect(dialog).toBeHidden();
    const item = page.getByRole("listitem").filter({ hasText: name });
    await expect(item).toContainText("Git");
    await expect(item).toContainText("https://github.com/acme");
    await expect(item).toContainText("Token stored");
  } finally {
    await page.goto("about:blank");
    const listed = await node.call<{ integrations: Array<{ id: string; name: string }> }>(
      "GET",
      `/v1/orgs/${node.org}/integrations`,
    );
    for (const made of listed.integrations.filter((each) => each.name === name)) {
      await dropIntegration(node, made.id);
    }
  }
});

test("keeps the next build argument's secret masked, and focus in the list, as rows go", async ({
  page,
  request,
}) => {
  const node = await other(request);
  await openHome(page);
  await page.goto(`/o/${node.org}/projects/${node.project}/builds`);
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

test(
  "opens the new build log and searches its output",
  { tag: "@mobile" },
  async ({ page, request }) => {
    const node = await other(request);
    const repo = `acme/log-${Date.now().toString(36)}`;
    await page.route("**/v1/builds/*/log*", (route) =>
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
    await openHome(page);
    await page.goto(`/o/${node.org}/projects/${node.project}/builds`);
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
  },
);

const runningBuild = (projectId: string): components["schemas"]["Build"] => ({
  id: "bld_01j0qp00000000000000000001",
  projectId,
  repository: "https://github.com/acme/demo",
  ref: "main",
  context: ".",
  dockerfile: "Dockerfile",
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

test("selects a Git repository and uses only its finished build in the wizard @mobile", async ({
  page,
  request,
}) => {
  const node = await other(request);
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
  await page.route(`**/v1/projects/${node.project}/builds`, (route) => {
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
    return route.fulfill({ json: { cursor: "1:1", builds: submitted ? [build, old] : [old] } });
  });
  await openHome(page);
  await page.goto(`/o/${node.org}/projects/${node.project}/new`);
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

test("rechecks a saved Git build before opening the new server form", async ({ page, request }) => {
  const node = await other(request);
  const build: components["schemas"]["Build"] = {
    ...runningBuild(node.project),
    state: "succeeded",
    imageAvailable: true,
    commit: "a1b2c3d".padEnd(40, "0"),
    finishedAt: new Date().toISOString(),
  };
  const path = `**/v1/projects/${node.project}/builds`;
  await page.route(path, (route) => route.fulfill({ json: { cursor: "1:1", builds: [build] } }));
  await openHome(page);
  await page.goto(`/o/${node.org}/projects/${node.project}/new`);
  const main = page.getByRole("main");
  await main.getByRole("button", { name: /acme\/demo/u }).click();
  const name = main.getByLabel("Name", { exact: true });
  await expect(name).toHaveValue("demo");
  const ready = Promise.withResolvers<void>();
  await page.route(path, async (route) => {
    await ready.promise;
    await route.fulfill({ json: { cursor: "1:2", builds: [{ ...build, imageAvailable: false }] } });
  });
  await page.reload();
  await expect(main.getByText("Loading source…")).toBeVisible();
  const gone = main.getByText(/This build is unavailable/u);
  await expect(gone).toHaveCount(0);
  ready.resolve();
  await expect(gone).toBeVisible();
  await main.getByRole("button", { name: /^PostgreSQL/u }).click();
  await expect(main.getByText("Step 2 of 5")).toBeVisible();
  await expect(name).toHaveValue("postgres");
});

test(
  "keeps a build running until cancellation is confirmed",
  { tag: "@mobile" },
  async ({ page, request }) => {
    const node = await other(request);
    const build = runningBuild(node.project);
    const id = build.id;
    let requests = 0;
    await page.route(`**/v1/projects/${node.project}/builds`, (route) =>
      route.fulfill({ json: { cursor: "1:1", builds: [build] } }),
    );
    await page.route(`**/v1/builds/${id}/log*`, (route) =>
      route.fulfill({
        json: {
          entries: route.request().url().includes("after=") ? [] : [{ seq: 41, text: "Building…" }],
          next: 41,
          epoch: "test",
          reset: false,
          done: false,
        },
      }),
    );
    await page.route(`**/v1/builds/${id}/cancel`, (route) => {
      requests++;
      return route.fulfill({ json: build });
    });
    await openHome(page);
    await page.goto(`/o/${node.org}/projects/${node.project}/builds`);
    await page.getByRole("button", { name: /View log for .*acme\/demo/u }).click();
    const sheet = page.getByRole("dialog", { name: /acme\/demo/u });
    await expect(sheet.getByText(/Showing the latest/u)).toBeVisible();
    const cancel = sheet.getByRole("button", { name: "Cancel build" });
    await cancel.click();
    const confirm = page.getByRole("alertdialog");
    await confirm.getByRole("button", { name: "Keep build" }).click();
    await expect(confirm).toHaveCount(0);
    expect(requests).toBe(0);
    await cancel.click();
    await confirm.getByRole("button", { name: "Cancel build" }).click();
    await expect(sheet.getByRole("button", { name: "Cancelling…" })).toBeDisabled();
    expect(requests).toBe(1);
  },
);

test("says why a rebuild was refused", async ({ page, request, refusals }) => {
  const node = await other(request);
  const builds = `/v1/projects/${node.project}/builds`;
  const made = await node.call<{ buildId: string }>("POST", builds, {
    repository: "https://github.com/acme/rebuild",
    ref: "main",
    args: { VERSION: { value: "1.2" }, TOKEN: { value: "s3cret", secret: true } },
  });
  await expect
    .poll(
      async () =>
        (await node.call<{ build: { state: string } }>("GET", `/v1/builds/${made.buildId}`)).build
          .state,
      { timeout: 20_000 },
    )
    .not.toBe("running");
  refusals.push({ method: "POST", path: builds, status: 409 });
  await page.route(`**${builds}`, (route) =>
    route.request().method() === "POST"
      ? route.fulfill({
          status: 409,
          contentType: "application/problem+json",
          body: JSON.stringify({ title: "The repository moved." }),
        })
      : route.fallback(),
  );
  await openHome(page);
  await page.goto(`/o/${node.org}/projects/${node.project}/builds`);
  await page
    .getByRole("button", { name: /View log for .*acme\/rebuild/u })
    .first()
    .click();
  const sheet = page.getByRole("dialog", { name: /acme\/rebuild/u });
  await sheet.getByText("Build details").click();
  await expect(sheet.getByText("TOKEN")).toBeVisible();
  await expect(sheet).not.toContainText("s3cret");
  const rebuilding = page.waitForRequest(
    (req) => req.method() === "POST" && pathOf(req.url()) === builds,
  );
  await sheet.getByRole("button", { name: "Rebuild", exact: true }).click();
  expect((await rebuilding).postDataJSON()).toMatchObject({ argsFrom: made.buildId });
  await expect(
    page.getByRole("region", { name: "Notifications" }).getByText("The repository moved."),
  ).toBeVisible();
});

test("keeps a new backup policy's backups in an S3 bucket", async ({ page, request }) => {
  const node = await other(request);
  const stamp = Date.now().toString(36);
  const store = await node.call<{ id: string }>("POST", `/v1/orgs/${node.org}/integrations`, {
    name: `Offsite ${stamp}`,
    kind: "s3",
    address: "https://s3.eu-west-1.amazonaws.com",
    accessKeyId: "AKIASMOKE",
    credential: "smoke-secret",
  });
  const policy = `offsite-${stamp}`;
  try {
    await openHome(page);
    await page.goto(`/o/${node.org}/settings`);
    await page.getByRole("button", { name: "New policy", exact: true }).click();
    const create = page.getByRole("button", { name: "Create policy", exact: true });
    const form = page.locator("form").filter({ has: create });
    await form.getByLabel("Name", { exact: true }).fill(policy);
    await form.getByLabel("Destination", { exact: true }).click();
    await page
      .getByRole("option", { name: `S3: Offsite ${stamp} (https://s3.eu-west-1.amazonaws.com)` })
      .click();
    await expect(create).toBeDisabled();
    await form.getByLabel("Bucket", { exact: true }).fill("alloco-backups");
    await form.getByLabel("Prefix", { exact: true }).fill(`${stamp}/`);
    await create.click();
    const row = page.getByRole("button", { name: new RegExp(policy, "u") });
    await expect(row).toContainText("S3: alloco-backups");
    const saved = await node.call<{
      policies: Array<{ name: string; destination: Record<string, unknown> }>;
    }>("GET", `/v1/orgs/${node.org}/backup-policies`);
    expect(saved.policies.find((each) => each.name === policy)?.destination).toEqual({
      kind: "s3",
      integrationId: store.id,
      bucket: "alloco-backups",
      region: "us-east-1",
      prefix: `${stamp}/`,
      addressing: "path",
    });
  } finally {
    await page.goto("about:blank");
    const listed = await node.call<{ policies: Array<{ id: string; name: string }> }>(
      "GET",
      `/v1/orgs/${node.org}/backup-policies`,
    );
    for (const made of listed.policies.filter((each) => each.name === policy)) {
      await node.call("DELETE", `/v1/backup-policies/${made.id}`);
    }
    await dropIntegration(node, store.id);
  }
});

interface Process {
  readonly image: string;
  readonly capAdd: ReadonlyArray<string>;
  readonly shmSizeBytes: number | null;
  readonly cmd: ReadonlyArray<string> | null;
}

/** Edits `unit`'s process in its Settings tab: a command, /dev/shm and three capabilities. */
const editProcess = async (page: Page, org: string, unit: string) => {
  await page.goto(`/o/${org}/servers/${unit}/settings`);
  const card = page.getByRole("main");
  await expect(card.getByRole("button", { name: "Redeploy", exact: true })).toBeVisible();
  await expect(card.getByRole("button", { name: /^(Update|Reinstall)$/u })).toHaveCount(0);
  await page.getByRole("button", { name: "Edit process", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Edit process" });
  await expect(dialog.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
  const advanced = dialog.getByRole("button", { name: /^Advanced/u });
  // A process set past its image's defaults opens folded out already.
  if ((await advanced.getAttribute("aria-expanded")) !== "true") await advanced.click();
  await dialog.getByLabel("Command", { exact: true }).fill("serve\n--quiet");
  await dialog.getByLabel("Shared memory (/dev/shm, MiB)", { exact: true }).fill("4096");
  await expect(dialog.getByText(/at most the memory limit/u)).toBeVisible();
  await dialog.getByLabel("Shared memory (/dev/shm, MiB)", { exact: true }).fill("256");
  for (const capability of ["CHOWN", "SETUID", "SETGID"]) {
    await dialog.getByRole("checkbox", { name: new RegExp(`^${capability}`, "u") }).click();
  }
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await expect(dialog).toBeHidden({ timeout: 20_000 });
  await expect(card.getByText("CHOWN SETUID SETGID")).toBeVisible();
  await expect(card.getByText("256 MiB")).toBeVisible();
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: async (text: string) => {
          document.body.dataset["copied"] = text;
        },
      },
    });
  });
  await card.getByRole("button", { name: "Copy command", exact: true }).click();
  await expect(page.locator("body")).toHaveAttribute("data-copied", "serve\n--quiet");
};

test("edits an app's whole process, and a custom game's, after creating them", async ({
  page,
  request,
}) => {
  const node = await other(request);
  const units = await node.call<{ units: Array<{ id: string; name: string }> }>(
    "GET",
    `/v1/projects/${node.project}/units`,
  );
  const map = units.units.find((unit) => unit.name === "map")?.id ?? "";
  const read = (unit: string) =>
    node.call<{ unit: { revision: number; config: { process: Process } } }>(
      "GET",
      `/v1/units/${unit}`,
    );
  const before = (await read(map)).unit.config.process;
  const game = await node.call<{ unit: { id: string }; operationId: string | null }>(
    "POST",
    `/v1/projects/${node.project}/units`,
    {
      name: `custom-${Date.now().toString(36)}`,
      kind: "game",
      process: { image: before.image, user: { uid: 1000, gid: 1000 }, cmd: ["serve"] },
    },
  );
  if (game.operationId !== null) await node.wait(game.operationId);
  try {
    await openHome(page);
    for (const unit of [map, game.unit.id]) {
      await editProcess(page, node.org, unit);
      const after = (await read(unit)).unit.config.process;
      expect(after).toMatchObject({
        image: before.image,
        cmd: ["serve", "--quiet"],
        capAdd: ["CHOWN", "SETUID", "SETGID"],
        shmSizeBytes: 256 * 1024 * 1024,
      });
    }
  } finally {
    await page.goto("about:blank").catch(() => undefined);
    const now = await read(map);
    const restored = await node.call<{ operationId: string | null }>("PATCH", `/v1/units/${map}`, {
      revision: now.unit.revision,
      process: before,
    });
    if (restored.operationId !== null) await node.wait(restored.operationId);
    const deleting = await node.call<{ operationId: string }>(
      "DELETE",
      `/v1/units/${game.unit.id}`,
    );
    await node.wait(deleting.operationId);
  }
});

test("invites a new node admin from the node's people, who joins with the link", async ({
  page,
  browser,
  request,
}) => {
  const node = await other(request);
  const username = `admin-${Date.now().toString(36)}`;
  const password = "second-admin-password-123";
  await openHome(page);
  await page.goto("/node/people");
  await page.getByRole("button", { name: "Invite person", exact: true }).click();
  const form = page.getByRole("dialog", { name: "Invite to this node" });
  await form.getByLabel("Role", { exact: true }).click();
  await page.getByRole("option", { name: "Node Admin", exact: true }).click();
  await expect(form.getByText("Node (all organisations)", { exact: true })).toBeVisible();
  await form.getByRole("button", { name: "Create invite link", exact: true }).click();
  const made = page.getByRole("dialog", { name: "Invite link created" });
  const value = made.locator("code");
  const link = await value.innerText();
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { value: undefined }));
  await value.click();
  await expect(
    page.getByRole("region", { name: "Notifications" }).getByText("Could not copy to clipboard"),
  ).toBeVisible();
  expect(await page.evaluate(() => getSelection()?.toString())).toBe(link);
  await made.getByRole("button", { name: "Done", exact: true }).click();
  const invites = page.getByRole("list", { name: "Invite links" });
  await expect(invites.getByRole("listitem").first()).toContainText(
    /Node Admin\s*on\s*the whole node/u,
  );

  const context = await browser.newContext({
    baseURL: nodeOf(test.info().parallelIndex).url,
    storageState: SIGNED_OUT,
  });
  try {
    const guest = await context.newPage();
    await guest.goto(link);
    await expect(guest.getByText("Join this node as Node Admin.")).toBeVisible();
    await expect(guest.getByText("every organisation and the node itself")).toBeVisible();
    await guest.getByLabel("Username").fill(username);
    await guest.getByLabel("Password", { exact: true }).fill(password);
    await guest.getByLabel("Confirm password", { exact: true }).fill(password);
    await guest.getByRole("button", { name: "Create account and join", exact: true }).click();
    await expect(guest).not.toHaveURL(/\/invite/u);
    await guest.goto("/node/people");
    await expect(guest.getByRole("main").getByText(username, { exact: true })).toBeVisible();
    // A Node Admin hands the same on.
    await expect(guest.getByRole("button", { name: "Invite person", exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByRole("main").getByText(username, { exact: true })).toBeVisible();
    await expect(invites.getByText("Used", { exact: true }).first()).toBeVisible();
  } finally {
    await context.close();
    const left = await node.call<{ invites: Array<{ id: string; state: string }> }>(
      "GET",
      "/v1/node/invites",
    );
    for (const invite of left.invites.filter((each) => each.state === "pending")) {
      await node.call("DELETE", `/v1/invites/${invite.id}`);
    }
    const people = await node.call<{
      people: Array<{ id: string; username: string; nodeMembership: { id: string } | null }>;
    }>("GET", "/v1/people");
    const joined = people.people.find((each) => each.username === username);
    if (joined !== undefined) {
      if (joined.nodeMembership !== null) {
        await node.call("DELETE", `/v1/memberships/${joined.nodeMembership.id}`);
      }
      await node.call("PATCH", `/v1/people/${joined.id}`, { disabled: true });
    }
  }
});
