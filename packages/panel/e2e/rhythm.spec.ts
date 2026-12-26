import { expect, type Page } from "@playwright/test";

import {
  manageKeys,
  openChangedFile,
  patchJson,
  setSimulatedKeyboardHeight,
  type WorkerNode,
  withToken,
} from "./harness.ts";
import { probeMessages } from "./messages.ts";
import { headOf, probeLook, probeRhythm } from "./rhythm.ts";
import { test, waitUntilSettled } from "./visualHelpers.ts";
import type { Schemas } from "./wire.ts";

const problemsOn = async (page: Page) => [
  ...(await page.evaluate(probeRhythm)),
  ...(await page.evaluate(probeLook)),
  ...(await page.evaluate(probeMessages)),
];

const under = (path: string, tabs: ReadonlyArray<string>) => [
  path,
  ...tabs.map((tab) => `${path}/${tab}`),
];

const tokenNamed = (id: string, name: string): Schemas["AgentToken"] => ({
  id,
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
    under(node.projectPath, ["builds", "volumes", "variables", "network", "access", "new"]),
  "a server": (node) =>
    under(node.paperPath, [
      "console",
      "files",
      "network",
      "backups",
      "variables",
      "volumes",
      "settings",
      "access",
    ]),
  "an organisation's settings": (node) =>
    ["settings", "members", "roles", "budget", "integrations", "shared"].map(
      (tab) => `${node.orgPath}/${tab}`,
    ),
  "the node's settings and your own": () => [
    "/settings",
    ...under("/node", ["people", "roles", "system", "logs", "history"]),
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
      data.tokens = [
        tokenNamed("tok_dep10y", "deploy-bot"),
        tokenNamed("tok_n1ght1", "nightly-backup-of-every-server"),
        { ...tokenNamed("tok_exp1rd", "laptop"), expiresAt: "2026-01-02T00:00:00Z" },
        { ...tokenNamed("tok_rev0kd", "old-laptop"), revokedAt: "2026-01-02T00:00:00Z" },
      ];
    });
    // Nor an off-site bucket, which brings its section more buttons.
    const bucket = {
      endpoint: "https://s3.example.com",
      region: "eu-west-1",
      bucket: "backups",
      prefix: "",
      accessKeyId: "AKIAEXAMPLE",
    };
    await patchJson<Schemas["NodeSettings"]>(page, "**/v1/system/settings", (settings) => {
      settings.systemBackupS3 = bucket;
    });
    await patchJson<Schemas["OffsiteBackups"]>(page, "**/v1/system/backups/offsite", (offsite) => {
      offsite.destination = bucket;
    });
    for (const path of screens(node)) {
      await page.setViewportSize({ width, height });
      await page.goto(path);
      await waitUntilSettled(page);
      for (const each of widths) {
        await page.setViewportSize({ width: each, height });
        await waitUntilSettled(page);
        expect.soft(await problemsOn(page), `${path} at ${each}px`).toEqual([]);
      }
    }
  });
}

test(
  "keeps one rhythm on a folder and an open file, changed and typed in",
  { tag: "@mobile" },
  async ({ page, node }) => {
    await manageKeys(page);
    const { width = 0, height = 0 } = page.viewportSize() ?? {};
    const phone = width < 768;
    const widths = phone ? [width, 360, 320] : [1920, 1024, 800];
    const measure = async (what: string) => {
      for (const each of widths) {
        await page.setViewportSize({ width: each, height });
        await waitUntilSettled(page);
        expect.soft(await problemsOn(page), `${what} at ${each}px`).toEqual([]);
      }
    };
    await page.goto(`${node.paperPath}/files?path=${encodeURIComponent("/data/logs")}`);
    await expect(page.getByRole("button", { name: "latest.log", exact: true })).toBeVisible();
    await measure("a folder");
    await page.getByRole("button", { name: "latest.log", exact: true }).click();
    await expect(page.getByRole("textbox", { name: /^Contents of/u })).toBeVisible();
    await measure("an open file");
    await openChangedFile(page, node);
    await measure("a changed file");
    if (!phone) return;
    await setSimulatedKeyboardHeight(page, 400);
    await expect(page.getByRole("toolbar", { name: "Typing keys" })).toBeVisible();
    await measure("a file being typed in");
  },
);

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
        expect.soft(await problemsOn(page), `${what} at ${each}px`).toEqual([]);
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

test(
  "keeps one rhythm on roles and people once they are open, and on an approval",
  { tag: "@mobile" },
  async ({ page, node }) => {
    // Six screens at four widths: more than a busy machine measures in the usual time.
    test.slow();
    await patchJson<{ roles: Array<Schemas["Role"]> }>(page, "**/v1/orgs/*/roles", ({ roles }) => {
      const [first] = roles;
      if (first === undefined) throw new Error("no role to repeat");
      const name = "Community moderator for the survival and testing servers";
      roles.push({ ...first, id: "rol_01m83gn9e8ef7bz15dxksj99sv", name, builtIn: false });
    });
    const { width = 0, height = 0 } = page.viewportSize() ?? {};
    const widths = width < 768 ? [430, 390, 360, 320] : [1920, 1440, 1024, 800];
    const measure = async (what: string) => {
      for (const each of widths) {
        await page.setViewportSize({ width: each, height });
        await waitUntilSettled(page);
        expect.soft(await problemsOn(page), `${what} at ${each}px`).toEqual([]);
      }
    };
    const screens: ReadonlyArray<readonly [path: string, rows: ReadonlyArray<string | RegExp>]> = [
      [`${node.orgPath}/roles`, [/^Owner/u, /^Community moderator/u]],
      ["/node/roles", [/^Node Admin/u]],
      [`${node.orgPath}/members`, [/^admin/u]],
      [`${node.projectPath}/access`, [/^admin/u]],
      ["/node/people", ["Where admin was added"]],
    ];
    for (const [path, rows] of screens) {
      await page.goto(path);
      for (const name of rows) {
        const row = page.getByRole("main").getByRole("button", { name, expanded: false }).first();
        await row.click();
      }
      await expect(page.getByRole("main").getByRole("tree").first()).toBeVisible();
      await measure(`${path}, open`);
    }
    await withToken(node, async (path) => {
      await page.goto(`${path}?add=console.exec:${node.map}&reason=Deploys+need+a+shell`);
      await expect(page.getByRole("button", { name: /^Add \d/u })).toBeEnabled();
      await measure("an approval");
    });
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
  "Find a role or permission": (node) => `${node.orgPath}/roles`,
  "Find a person or role": (node) => `${node.orgPath}/members`,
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

/** Each page that is one list, with the request its rows wait for. */
const LISTS: Readonly<
  Record<string, readonly [path: (node: WorkerNode) => string, request: string]>
> = {
  Members: [(node) => `${node.orgPath}/members`, "**/v1/memberships?*"],
  Roles: [(node) => `${node.orgPath}/roles`, "**/v1/orgs/*/roles"],
  "Node people": [() => "/node/people", "**/v1/people"],
  "Node roles": [() => "/node/roles", "**/v1/node/roles"],
};

test(
  "keeps the head of a list in place while it loads",
  { tag: "@mobile" },
  async ({ page, node }) => {
    for (const [name, [pathOf, request]] of Object.entries(LISTS)) {
      let answer = () => {};
      const held = new Promise<void>((resolve) => {
        answer = resolve;
      });
      await page.route(request, async (route) => {
        await held;
        await route.continue();
      });
      await page.goto(pathOf(node));
      const toolbar = page.getByRole("main").locator('[data-slot="group-toolbar"]').first();
      const count = page
        .getByRole("main")
        .getByRole("status")
        .filter({ hasText: /people|person|roles/u });
      await expect(toolbar).toBeVisible();
      await expect(count).toHaveCount(0);
      const before = await toolbar.boundingBox();
      answer();
      await expect(count).toHaveText(/^\d+ (?:people|person|roles)$/u);
      expect.soft(await toolbar.boundingBox(), name).toEqual(before);
    }
  },
);
