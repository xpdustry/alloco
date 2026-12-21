/**
 * One rhythm on every screen (see rhythm.ts), at the widths where layouts change, and a toolbar that
 * holds still while a list is filtered.
 */
import { expect, type Page } from "@playwright/test";

import type { Schemas } from "../src/api/client.ts";
import { patchJson, type WorkerNode } from "./harness.ts";
import { headOf, probeRhythm } from "./rhythm.ts";
import { test, waitUntilSettled } from "./visualHelpers.ts";

const under = (path: string, tabs: ReadonlyArray<string>) => [
  path,
  ...tabs.map((tab) => `${path}/${tab}`),
];

const tokenNamed = (name: string): Schemas["AgentToken"] => ({
  id: `tok_${name}`,
  name,
  ownerId: "per_rhythm",
  grants: [],
  followsOwner: true,
  createdAt: "2026-01-01T00:00:00Z",
  lastUsedAt: null,
  expiresAt: null,
  revokedAt: null,
});

const AREAS: Readonly<Record<string, (node: WorkerNode) => ReadonlyArray<string>>> = {
  "the fleet, activity and recipes": (node) => [
    node.orgPath,
    `${node.orgPath}/history`,
    "/recipes",
  ],
  "a project": (node) =>
    under(node.projectPath, ["builds", "volumes", "variables", "network", "new"]),
  "a server": (node) =>
    under(node.paperPath, [
      "console",
      "files",
      "network",
      "backups",
      "variables",
      "volumes",
      "settings",
    ]),
  "an organisation's settings": (node) =>
    ["settings", "budget", "integrations", "shared"].map((tab) => `${node.orgPath}/${tab}`),
  "the node's settings and your own": () => [
    "/settings",
    ...under("/node", ["system", "logs", "history"]),
    "/account",
  ],
};

for (const [area, screens] of Object.entries(AREAS)) {
  test(`keeps one rhythm on ${area}`, { tag: "@mobile" }, async ({ page, node }) => {
    const { width = 0, height = 0 } = page.viewportSize() ?? {};
    const widths = width < 768 ? [width, 360, 320] : [1920, 1024, 800];
    // A server says so above its tabs while a restart is due, which the seed never has.
    await patchJson<{ unit: Schemas["Unit"] }>(page, "**/v1/units/*", ({ unit }) => {
      if (unit.config !== null)
        Object.assign(unit.config, { pendingRestart: true, pendingRestartReasons: ["image"] });
    });
    // Nor does it have agent tokens, whose columns take names once there are two.
    await patchJson<{ tokens: Array<Schemas["AgentToken"]> }>(page, "**/v1/me/tokens", (data) => {
      data.tokens = [tokenNamed("deploy-bot"), tokenNamed("nightly-backup-of-every-server")];
    });
    for (const path of screens(node)) {
      await page.setViewportSize({ width, height });
      await page.goto(path);
      await waitUntilSettled(page);
      for (const each of widths) {
        await page.setViewportSize({ width: each, height });
        await waitUntilSettled(page);
        expect.soft(await page.evaluate(probeRhythm), `${path} at ${each}px`).toEqual([]);
      }
    }
  });
}

test(
  "keeps one rhythm on runs, open operations and files without volumes",
  { tag: "@mobile" },
  async ({ page, node }) => {
    for (const [list, key] of [
      ["files/roots", "mounts"],
      ["managed-files", "files"],
      ["key-patches", "patches"],
    ] as const)
      await patchJson<Record<string, unknown>>(page, `**/v1/units/*/${list}`, (json) => {
        json[key] = [];
      });
    await patchJson<{ files: Array<unknown> }>(page, "**/v1/me/pins", (json) => {
      json.files = [];
    });
    const { width = 0, height = 0 } = page.viewportSize() ?? {};
    const widths = width < 768 ? [width, 360, 320] : [1920, 1024, 800];
    const measure = async (what: string) => {
      for (const each of widths) {
        await page.setViewportSize({ width: each, height });
        await waitUntilSettled(page);
        expect.soft(await page.evaluate(probeRhythm), `${what} at ${each}px`).toEqual([]);
      }
    };
    await page.goto(`${node.paperPath}/files`);
    await expect(page.getByText("No volumes to browse")).toBeVisible();
    await measure("files");
    await page.goto(`${node.paperPath}/history`);
    await page.getByRole("button", { name: "Runs" }).click();
    await expect(page.getByRole("list", { name: "Run history" })).toBeVisible();
    await measure("runs");
    // An open operation, whose steps end on a badge and a log.
    await page.goto(`${node.projectPath}/history`);
    await page.getByRole("button", { name: "Operations" }).click();
    await page.locator("main li button[aria-expanded=false]").first().click();
    await waitUntilSettled(page);
    await measure("operations");
  },
);

test("keeps the words of an activity row as clear under the pointer", async ({ page, node }) => {
  // An entry about a crash leads to the console.
  await patchJson<{ entries: Array<Schemas["HistoryEntry"]> }>(
    page,
    /\/v1\/history\?/u,
    ({ entries }) => {
      for (const entry of entries) Object.assign(entry, { verb: "unit.halted", operationId: null });
    },
  );
  await page.goto(node.paperPath);
  const rows = page.locator("main ol > li").filter({ has: page.locator("a.absolute") });
  await expect(rows.first()).toBeVisible();
  await rows.first().hover();
  // The link lies over the words, so whatever it paints greys them out.
  const paint = rows.first().locator("a.absolute");
  await expect(paint).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(rows.first()).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
});

/** Enough of everything to filter, with counts of two digits, which take the most room. */
const fill = async (page: Page) => {
  const twelve = <T extends { readonly id: string }>(
    list: Array<T>,
    rest: (n: number) => object,
  ) => {
    const [first] = list;
    if (first === undefined) throw new Error("nothing to repeat");
    while (list.length < 12) {
      const n = list.length;
      list.push({ ...first, id: `${first.id.slice(0, -2)}${n + 10}`, ...rest(n) });
    }
  };
  await patchJson<{ recipes: Array<Schemas["Recipe"]> }>(page, "**/v1/recipes", (json) =>
    twelve(json.recipes, (n) => ({ slug: `postgres-${n}`, name: `PostgreSQL ${n}` })),
  );
  await patchJson<{ people: Array<Schemas["Person"]> }>(page, "**/v1/people", (json) =>
    twelve(json.people, (n) => ({ username: `person-${n}` })),
  );
  await patchJson<{ roles: Array<Schemas["Role"]> }>(page, "**/v1/orgs/*/roles", (json) =>
    twelve(json.roles, (n) => ({ name: `role-${n}`, builtIn: false, holders: 0 })),
  );
  let real = "";
  await patchJson<Schemas["VolumeList"]>(page, "**/v1/projects/*/volumes", (json) => {
    real = json.volumes[0]?.id ?? "";
    twelve(json.volumes, (n) => ({ name: `volume-${n}`, mounters: [] }));
  });
  let own: ReadonlyArray<string> = [];
  await patchJson<{ projects: Array<Schemas["Project"]> }>(
    page,
    "**/v1/orgs/*/projects",
    (json) => {
      own = json.projects.map((project) => project.id);
      twelve(json.projects, (n) => ({ name: `project-${n}` }));
    },
  );
  await page.route("**/v1/projects/*/units", async (route) => {
    const asked = route.request().url();
    const real = own.length === 0 || own.some((id) => asked.includes(`/${id}/`));
    // A project that was made up has the servers of a real one.
    const response = await route.fetch({
      url: real ? asked : asked.replace(/prj_[^/]+/u, own[0] ?? ""),
    });
    const json = (await response.json()) as { units: Array<Schemas["Unit"]> };
    if (real && json.units.length > 0) twelve(json.units, (n) => ({ name: `server-${n}` }));
    await route.fulfill({ response, json });
  });
  await page.route("**/v1/volumes/*/usage", async (route) => {
    const url = route
      .request()
      .url()
      .replace(/vol_[^/]+/u, real);
    await route.fulfill({ response: await route.fetch({ url }) });
  });
};

const FILTERED: Readonly<Record<string, (node: WorkerNode) => string>> = {
  "Filter projects and servers": (node) => node.orgPath,
  "Filter by name or status": (node) => node.projectPath,
  "Search volumes": (node) => `${node.projectPath}/volumes`,
  "Search recipes": () => "/recipes",
  "Filter by name, role or status": () => "/node/people",
};

for (const [search, pathOf] of Object.entries(FILTERED)) {
  test(`holds still under “${search}”`, { tag: "@mobile" }, async ({ page, node }) => {
    await fill(page);
    const { width = 0, height = 0 } = page.viewportSize() ?? {};
    await page.goto(pathOf(node));
    const field = page.getByRole("textbox", { name: search });
    for (const each of width < 768 ? [width, 360, 320] : [1920, 1024, 800]) {
      await page.setViewportSize({ width: each, height });
      await expect(field).toBeVisible();
      await waitUntilSettled(page);
      const before = await page.evaluate(headOf, search);
      expect(before.length, search).toBeGreaterThan(1);
      await field.fill("zz");
      await waitUntilSettled(page);
      expect.soft(await page.evaluate(headOf, search), `at ${each}px`).toEqual(before);
      await field.fill("");
    }
  });
}

test(
  "keeps the recipes toolbar still as the kind changes",
  { tag: "@mobile" },
  async ({ page }) => {
    await fill(page);
    await page.goto("/recipes");
    await waitUntilSettled(page);
    const before = await page.evaluate(headOf, "Search recipes");
    await page.getByRole("combobox", { name: "Category" }).click();
    await page.getByRole("option", { name: "Databases" }).click();
    await waitUntilSettled(page);
    expect(await page.evaluate(headOf, "Search recipes")).toEqual(before);
  },
);

test(
  "keeps one line beside the history as an entry unfolds",
  { tag: "@mobile" },
  async ({ page, node }) => {
    await page.goto(`${node.paperPath}/history`);
    await page
      .getByRole("button", { name: /, details$/u })
      .first()
      .click();
    const step = page.getByRole("list", { name: "Operation steps" }).getByRole("listitem").first();
    await expect(step).toBeVisible();
    await waitUntilSettled(page);
    const drawn = (el: Element, pseudo?: string) => {
      const { borderLeftWidth, borderLeftColor } = getComputedStyle(el, pseudo);
      return [el.getBoundingClientRect().left, borderLeftWidth, borderLeftColor];
    };
    // The first step's curve leaves the line from on top of it: drawn otherwise, it looks thicker.
    const curve = await step.evaluate(drawn, "::before");
    expect(await page.locator("main [data-rail]:visible").first().evaluate(drawn)).toEqual(curve);
  },
);
