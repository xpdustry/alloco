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
    const widths = width < 768 ? [width, 320] : [1920, 1024, 800];
    // A server says so above its tabs while a restart is due, which the seed never has.
    await patchJson<{ unit: Schemas["Unit"] }>(page, "**/v1/units/*", ({ unit }) => {
      if (unit.config !== null)
        Object.assign(unit.config, { pendingRestart: true, pendingRestartReasons: ["image"] });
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
