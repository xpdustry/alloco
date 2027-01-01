import { BuiltInRoles } from "@alloco/contract";
import { expect, type Page, type Request } from "@playwright/test";

import {
  boxOf,
  manageKeys,
  openChangedFile,
  patchJson,
  setSimulatedKeyboardHeight,
  type WorkerNode,
  withToken,
} from "./harness.ts";
import { probeMessages } from "./messages.ts";
import { headOf, probeLook, probeRhythm } from "./rhythm.ts";
import {
  assertCleanLayout,
  assertSurfaceConsistency,
  checkTaskSurface,
  test,
  touchOn,
  waitUntilSettled,
} from "./visualHelpers.ts";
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

const RELEASE = {
  version: "2026.12.16",
  allocoImage: "alloco",
  gatewayImage: null,
  builderImage: null,
  upToDate: false,
};

const AREAS: Readonly<Record<string, (node: WorkerNode) => ReadonlyArray<string>>> = {
  "the fleet, activity and recipes": (node) => [
    node.orgPath,
    `${node.orgPath}/history`,
    "/recipes",
  ],
  "a project": (node) =>
    under(node.projectPath, [
      "builds",
      "volumes",
      "variables",
      "network",
      "access",
      "history",
      "new",
    ]),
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

/** The areas whose cards and headings cut nothing off. */
const CONTAINED = new Set(["the fleet, activity and recipes", "a server"]);

for (const [area, screens] of Object.entries(AREAS)) {
  test(`keeps one rhythm on ${area}`, { tag: "@mobile" }, async ({ page, node }) => {
    const { width = 0, height = 0 } = page.viewportSize() ?? {};
    const widths = width < 768 ? [width, 360, 320] : [1920, 1024, 800];
    // A server says so above its tabs while a restart is due, which the seed never has.
    await patchJson<{ unit: Schemas["Unit"] }>(page, "**/api/units/*", ({ unit }) => {
      if (unit.config !== null)
        Object.assign(unit.config, { pendingRestart: true, pendingRestartReasons: ["image"] });
    });
    // Nor does it have agent tokens, whose columns take names once there are two.
    await patchJson<{ tokens: Array<Schemas["AgentToken"]> }>(page, "**/api/me/tokens", (data) => {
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
    await patchJson<Schemas["NodeSettings"]>(page, "**/api/system/settings", (settings) => {
      settings.systemBackupS3 = bucket;
    });
    await patchJson<Schemas["OffsiteBackups"]>(page, "**/api/system/backups/offsite", (offsite) => {
      offsite.destination = bucket;
    });
    // Nor a release on offer, or a gateway that runs an image of that release.
    await patchJson<Schemas["SystemUpdateStatus"]>(page, "**/api/system/update", (status) => {
      Object.assign(status, {
        supported: true,
        available: { ...RELEASE, checkedAt: new Date().toISOString() },
        record: {
          updateId: "u1",
          kind: "update",
          stage: "done",
          targetVersion: "2026.12.15",
          failure: null,
          updatedAt: "2026-01-01T00:00:00Z",
        },
      });
    });
    await patchJson<{ gateway: { container: { image: string | null } } }>(
      page,
      "**/api/system/status",
      ({ gateway }) => {
        gateway.container.image = `ghcr.io/xpdustry/alloco-gateway@sha256:${"a2".repeat(32)}`;
      },
    );
    for (const path of screens(node)) {
      await page.setViewportSize({ width, height });
      await page.goto(path);
      await waitUntilSettled(page);
      for (const each of widths) {
        await page.setViewportSize({ width: each, height });
        await waitUntilSettled(page);
        expect.soft(await problemsOn(page), `${path} at ${each}px`).toEqual([]);
        if (!CONTAINED.has(area)) continue;
        await assertCleanLayout(page, `${path} at ${each}px`);
        await assertSurfaceConsistency(page, `${path} at ${each}px`);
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
      await patchJson<Record<string, unknown>>(page, `**/api/units/*/${list}`, (json) => {
        json[key] = [];
      });
    await patchJson<{ pins: { files: Array<unknown> } }>(page, "**/api/me", (json) => {
      json.pins.files = [];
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
    await patchJson<{ pins: { files: Array<unknown> } }>(page, "**/api/me", (json) => {
      json.pins.files = [{ unitId: node.paper, path: "/etc/caddy/Caddyfile" }];
    });
    await page.reload();
    await expect(page.getByRole("button", { name: "Caddyfile" })).toBeVisible();
    await measure("files outside volumes");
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
    await patchJson<{ roles: Array<Schemas["Role"]> }>(page, "**/api/orgs/*/roles", ({ roles }) => {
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
    /\/api\/history\?/u,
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
  await patchJson<{ recipes: Array<Schemas["Recipe"]> }>(page, "**/api/recipes", (json) =>
    twelve(json.recipes, (n) => ({ slug: `postgres-${n}`, name: `PostgreSQL ${n}` })),
  );
  await patchJson<{ people: Array<Schemas["Person"]> }>(page, "**/api/people", (json) =>
    twelve(json.people, (n) => ({ username: `person-${n}` })),
  );
  await patchJson<{ roles: Array<Schemas["Role"]> }>(page, "**/api/orgs/*/roles", (json) =>
    twelve(json.roles, (n) => ({ name: `role-${n}`, builtIn: false, holders: 0 })),
  );
  let real = "";
  await patchJson<Schemas["VolumeList"]>(page, "**/api/projects/*/volumes", (json) => {
    real = json.volumes[0]?.id ?? "";
    twelve(json.volumes, (n) => ({ name: `volume-${n}`, mounters: [] }));
  });
  let own: ReadonlyArray<string> = [];
  await patchJson<{ projects: Array<Schemas["Project"]> }>(
    page,
    "**/api/orgs/*/projects",
    (json) => {
      own = json.projects.map((project) => project.id);
      twelve(json.projects, (n) => ({ name: `project-${n}` }));
    },
  );
  await page.route("**/api/projects/*/units", async (route) => {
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
  await page.route("**/api/volumes/*/usage", async (route) => {
    const url = route
      .request()
      .url()
      .replace(/vol_[^/]+/u, real);
    await route.fulfill({ response: await route.fetch({ url }) });
  });
};

const FILTERED: Readonly<Record<string, (node: WorkerNode) => string>> = {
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
      // A list that a filter empties says so, and leads back to all of it.
      const none = page.getByRole("main").locator('[data-slot="card"] [data-slot="empty"]');
      await none.getByRole("button", { name: /^Clear filters?$/u }).click();
      await expect(field).toHaveValue("");
      await expect(none).toHaveCount(0);
      if (width >= 768) await expect(field).toBeFocused();
      else await expect(page.locator("main :is(h1, h2):focus")).toHaveCount(1);
    }
  });
}

for (const [search, pathOf] of Object.entries(FILTERED).slice(0, 1)) {
  test(`holds still as a state empties “${search}”`, { tag: "@mobile" }, async ({ page, node }) => {
    await patchJson<{ units: Array<Schemas["Unit"]> }>(page, "**/api/projects/*/units", (json) => {
      json.units = json.units.filter(({ observedState }) => observedState === "running");
    });
    await page.goto(pathOf(node));
    const main = page.getByRole("main");
    await expect(page.getByRole("textbox", { name: search })).toBeVisible();
    await waitUntilSettled(page);
    // The filter's own button grows by its label, so only the heights are compared.
    const tops = async () =>
      (await page.evaluate(headOf, search)).map((each) => each.split(/ at |, /u).at(-1));
    const before = await tops();
    await main.getByRole("button", { name: /^Filter by state/u }).click();
    await page.getByRole("menuitem", { name: "Attention" }).click();
    const none = main.locator('[data-slot="card"] [data-slot="empty"]');
    await expect(none.getByText("No servers need attention")).toBeVisible();
    await waitUntilSettled(page);
    expect((await tops()).at(-1)).toBe(before.at(-1));
    // Nothing warns of zero problems.
    await expect(main.getByRole("button", { name: /^Needs attention/u })).toHaveCount(0);
    expect(await problemsOn(page)).toEqual([]);
    await none.getByRole("button", { name: "Clear filter" }).click();
    await expect(none).toHaveCount(0);
  });
}

test(
  "keeps one rhythm on a crashed run, a person added twice and the places to go to",
  { tag: "@mobile" },
  async ({ page, node }) => {
    const { width = 0, height = 0 } = page.viewportSize() ?? {};
    const measure = async (what: string) => {
      for (const each of width < 768 ? [width, 390, 360, 320] : [1920, 1024, 800]) {
        await page.setViewportSize({ width: each, height });
        await waitUntilSettled(page);
        expect.soft(await problemsOn(page), `${what} at ${each}px`).toEqual([]);
      }
      await page.setViewportSize({ width, height });
    };
    // A run of another year says its year, which takes a second line.
    await page.clock.setFixedTime("2026-01-20T10:00:00Z");
    const crashed: Schemas["UnitRun"] = {
      id: "run_01m83gn9e8ef7bz15dxksj99sv",
      startedAt: "2026-01-09T10:00:00Z",
      exitedAt: "2026-01-09T11:15:00Z",
      exitCode: 1,
      cause: "crash",
      hasLogs: true,
      firstSeq: 1,
    };
    await patchJson<Schemas["UnitRunList"]>(page, /\/runs(?:\?|$)/u, ({ runs }) => {
      runs.splice(1, runs.length, crashed);
    });
    await page.route(`**/runs/${crashed.id}/logs*`, (route) =>
      route.fulfill({ json: { lines: [], truncated: false, available: false } }),
    );
    await page.goto(`${node.paperPath}/console?run=${crashed.id}`);
    await expect(page.getByText("Exit code 1, restarted")).toBeVisible();
    await measure("a crashed run");

    const { person } = await node.call<{ person: { id: string } }>("GET", "/api/me");
    const { id } = await node.call<{ id: string }>("POST", "/api/memberships", {
      personId: person.id,
      scope: `project:${node.project}`,
      roleId: BuiltInRoles.OPERATOR_ROLE_ID,
    });
    try {
      await page.goto(`${node.paperPath}/access`);
      await page
        .getByRole("main")
        .getByRole("button", { name: /^admin/u, expanded: false })
        .first()
        .click();
      await expect(page.getByText("Added in 2 places")).toBeVisible();
      await measure("a person added twice");
    } finally {
      await node.call("DELETE", `/api/memberships/${id}`);
    }

    await patchJson<{ mounts: Array<{ volumeName: string }> }>(
      page,
      "**/api/units/*/files/roots",
      ({ mounts }) => {
        for (const mount of mounts) mount.volumeName = "chaotic-attack-data";
      },
    );
    await patchJson<{ usage: object }>(page, "**/api/volumes/*/usage", ({ usage }) => {
      Object.assign(usage, { bytesUsed: 130_652_570, capBytes: 1_073_741_824 });
    });
    await page.goto(`${node.paperPath}/files`);
    await page.getByRole("button", { name: "Go to a volume or file" }).click();
    await expect(page.getByText("124.6 MiB of 1 GiB")).toBeVisible();
    await expect(page.getByRole("menuitem", { name: /chaotic-attack-data/u })).toBeVisible();
    await waitUntilSettled(page);
    expect(await problemsOn(page), "the places to go to").toEqual([]);
  },
);

/** Longer than S3 allows, and as long as the node does. */
const BUCKET = "long-example-bucket-for-game-backups-".repeat(7).slice(0, 220);

test(
  "says a long bucket name in whole, off its row",
  { tag: "@mobile" },
  async ({ page, node }) => {
    const { backupId, operationId } = await node.call<{ backupId: string; operationId: string }>(
      "POST",
      `/api/volumes/${node.world}/backups`,
    );
    await node.wait(operationId);
    await patchJson<{ backups: Array<Schemas["Backup"]> }>(
      page,
      "**/api/projects/*/backups",
      ({ backups }) => {
        for (const backup of backups)
          backup.destination = {
            kind: "s3",
            integrationId: "int_01m83gn9e8ef7bz15dxksj99sv",
            bucket: BUCKET,
            region: "eu-west-1",
            prefix: "",
          };
      },
    );
    const { width = 0, height = 0 } = page.viewportSize() ?? {};
    try {
      await page.goto(`${node.paperPath}/backups`);
      for (const each of width < 768 ? [width, 360, 320] : [1920, 1200, 1100, 1024, 800]) {
        await page.setViewportSize({ width: each, height });
        const place = page.getByRole("button", { name: `In the S3 bucket ${BUCKET}` }).first();
        await expect(place).toBeVisible();
        await waitUntilSettled(page);
        expect.soft(await problemsOn(page), `at ${each}px`).toEqual([]);
        await place.click();
        const name = page.getByText(BUCKET);
        await expect(name).toBeVisible();
        const { x, width: wide } = await boxOf(name);
        expect(x >= 0 && x + wide <= each, `the bucket's name at ${each}px`).toBe(true);
        await page.keyboard.press("Escape");
        await expect(name).toHaveCount(0);
      }
    } finally {
      await node.call("DELETE", `/api/backups/${backupId}`);
    }
  },
);

test("keeps its rhythm as every long value unfolds", { tag: "@mobile" }, async ({ page, node }) => {
  const { width = 0, height = 0 } = page.viewportSize() ?? {};
  for (const tab of ["variables", "volumes", "settings", "network"])
    for (const each of width < 768 ? [width, 320] : [1440, 800]) {
      await page.setViewportSize({ width: each, height });
      await page.goto(`${node.paperPath}/${tab}`);
      await waitUntilSettled(page);
      const folded = page.getByRole("main").getByRole("button", { name: /^Expand /u });
      for (let left = await folded.count(); left > 0; left -= 1) await folded.first().click();
      await waitUntilSettled(page);
      expect.soft(await problemsOn(page), `${tab} at ${each}px`).toEqual([]);
    }
});

test(
  "ends a list with a row that brings more of it",
  { tag: "@mobile" },
  async ({ page, node }) => {
    await patchJson<{ entries: Array<Schemas["HistoryEntry"]>; nextBefore: string | null }>(
      page,
      /\/api\/history\?/u,
      (json) => {
        json.nextBefore = json.entries.at(-1)?.id ?? null;
      },
    );
    await page.goto(`${node.orgPath}/history`);
    const more = page.getByRole("button", { name: "Load more" });
    await more.scrollIntoViewIfNeeded();
    await waitUntilSettled(page);
    expect(await problemsOn(page)).toEqual([]);
    // Its far end answers and shows that it does.
    const { width, height } = await boxOf(more);
    const still = await more.evaluate((el) => getComputedStyle(el).backgroundColor);
    await more.hover({ position: { x: width - 4, y: height / 2 } });
    if ((page.viewportSize()?.width ?? 0) >= 768)
      await expect
        .poll(() => more.evaluate((el) => getComputedStyle(el).backgroundColor))
        .not.toBe(still);
    const asked = page.waitForRequest((request) => request.url().includes("before="));
    await more.click({ position: { x: width - 4, y: height / 2 } });
    await asked;
  },
);

test("lets no row show below the dock", { tag: "@phone" }, async ({ page, node }) => {
  await page.goto(`${node.paperPath}/settings`);
  await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();
  await waitUntilSettled(page);
  const { width = 0, height = 0 } = page.viewportSize() ?? {};
  // Rows reach the edge wherever the page stands, so any word there shows in one of these. The
  // scrollbar stands beside them.
  for (const top of [0, 60, 120, 180]) {
    await page
      .locator('main [data-slot="scroll-area-viewport"]')
      .first()
      .evaluate((el, to) => el.scrollTo({ top: to, behavior: "instant" }), top);
    const strip = await page.screenshot({
      clip: { x: 16, y: height - 8, width: width - 32, height: 8 },
    });
    const spread = await page.evaluate(
      async (bytes) => {
        const image = await createImageBitmap(new Blob([new Uint8Array(bytes)]));
        const canvas = new OffscreenCanvas(image.width, image.height);
        const context = canvas.getContext("2d");
        if (context === null) throw new Error("no canvas");
        context.drawImage(image, 0, 0);
        const { data } = context.getImageData(0, 0, image.width, image.height);
        const greens = [...data].filter((_, index) => index % 4 === 1);
        return greens.reduce((a, b) => Math.max(a, b)) - greens.reduce((a, b) => Math.min(a, b));
      },
      [...strip],
    );
    expect.soft(spread, `scrolled by ${top}px`).toBeLessThan(12);
  }
});

/** Where the cards of a page stand. */
const cardsOn = (page: Page) =>
  page.locator('main [data-slot="card"]:visible').evaluateAll((cards) =>
    cards.map((card) => {
      const { top, height } = card.getBoundingClientRect();
      return [Math.round(top), Math.round(height)];
    }),
  );

/** Waits until every read of the page has its answer and shows, except those that match `held`. */
const watchAnswers = (page: Page) => {
  const asked = new Set<Request>();
  let quiet = 0;
  page.on("request", (request) => {
    if (!/\/api\/(?!events)/u.test(request.url())) return;
    asked.add(request);
    // It may have its answer before the next look.
    quiet = 0;
  });
  page.on("requestfinished", (request) => asked.delete(request));
  page.on("requestfailed", (request) => asked.delete(request));
  return async (held?: RegExp) => {
    // An answer may ask for more, once it is drawn.
    quiet = 0;
    await expect
      .poll(
        async () => {
          await page.evaluate(
            () =>
              new Promise<void>((done) =>
                requestAnimationFrame(() => requestAnimationFrame(() => done())),
              ),
          );
          const open = [...asked].filter((request) => held?.test(request.url()) !== true);
          quiet = open.length === 0 ? quiet + 1 : 0;
          return quiet;
        },
        { message: "looks without a read under way", timeout: 15_000 },
      )
      .toBeGreaterThanOrEqual(3);
  };
};

for (const [name, late, path] of [
  ["the settings", "**/api/checks", () => "/settings"],
  ["the recipes", "**/api/checks", () => "/recipes"],
  ["a server", "**/api/checks", (node: WorkerNode) => node.paperPath],
] as const)
  test(`loads ${name} at the size it keeps`, { tag: "@mobile" }, async ({ page, node }) => {
    const answered = watchAnswers(page);
    const gate = Promise.withResolvers<void>();
    let held = 0;
    await page.route(late, async (route) => {
      held += 1;
      await gate.promise;
      await route.continue();
    });
    await page.goto(path(node));
    await expect.poll(() => held).toBeGreaterThan(0);
    await expect(page.locator('main [data-slot="card"]:visible').first()).toBeVisible();
    // A placeholder may grow with what else arrives, until only the held answer is missing.
    await answered(/\/api\/checks$/u);
    const loading = await cardsOn(page);
    expect(loading).not.toEqual([]);
    gate.resolve();
    await answered();
    await waitUntilSettled(page);
    expect(await cardsOn(page)).toEqual(expect.arrayContaining(loading));
  });

/** Pages that stack sections which each load by themselves. */
for (const [name, path] of [
  ["the node's health", () => "/node"],
  ["the node's settings", () => "/node/system"],
  ["an organisation's settings", (node: WorkerNode) => `${node.orgPath}/settings`],
  ["an organisation's budget", (node: WorkerNode) => `${node.orgPath}/budget`],
  ["your account", () => "/account"],
] as const)
  test(`shows ${name} at once`, { tag: "@mobile" }, async ({ page, node }) => {
    const answered = watchAnswers(page);
    let asked = 0;
    await page.route("**/api/**", async (route) => {
      // Answers come one after another, in no useful order.
      asked += 1;
      await new Promise((resolve) => setTimeout(resolve, 40 + (asked % 4) * 60));
      await route.continue().catch(() => {});
    });
    // The account's first card asks for nothing.
    await page.addInitScript(
      (first) => {
        // A page stops waiting after two seconds, which a busy machine may need for these answers.
        const { setTimeout: wait } = globalThis;
        Object.assign(globalThis, {
          setTimeout: (run: () => void, ms?: number) => wait(run, ms === 2000 ? 60_000 : ms),
        });
        const seen: Array<string> = [];
        Object.assign(globalThis, { seen });
        const look = () => {
          const cards = [...document.querySelectorAll("main [data-slot=card]")]
            .filter((card) => card.checkVisibility({ visibilityProperty: true }))
            .map((card) => card.getBoundingClientRect())
            .map(({ top, height }) => `${Math.round(top)}+${Math.round(height)}`)
            .slice(first)
            .join(" ");
          if (cards !== "" && cards !== seen.at(-1)) seen.push(cards);
          requestAnimationFrame(look);
        };
        requestAnimationFrame(look);
      },
      name === "your account" ? 1 : 0,
    );
    await page.goto(path(node));
    await expect(page.locator("main h2").last()).toBeVisible({ timeout: 15_000 });
    await answered();
    await waitUntilSettled(page);
    const seen = await page.evaluate(() => (globalThis as unknown as { seen: unknown }).seen);
    expect(seen).toHaveLength(1);
  });

test("does not hold a page back for one slow section", async ({ page }) => {
  await page.route("**/api/system/starts", () => {});
  await page.goto("/node/system");
  const updates = page.locator("main h2", { hasText: "Updates" });
  await expect(updates).toBeAttached();
  await expect(updates).toBeHidden();
  await expect(updates).toBeVisible();
  await expect(page.locator('main [data-slot="spinner"]:visible')).toHaveCount(1);
});

test(
  "leaves as much room above a project's totals as below them",
  { tag: "@mobile" },
  async ({ page, node }) => {
    await page.goto(node.projectPath);
    const totals = page.getByRole("group", { name: "Sort servers" });
    await expect(totals).toBeVisible();
    await waitUntilSettled(page);
    const room = await totals.evaluate((el) => {
      const { top, bottom } = el.getBoundingClientRect();
      const tabs = document.querySelector("main [data-section-nav]");
      const tile = el.parentElement?.querySelector('[data-slot="group-head"] [data-slot="tile"]');
      if (!tabs || !tile) throw new Error("no tabs or no list below the totals");
      return {
        above: Math.round(top - tabs.getBoundingClientRect().bottom),
        below: Math.round(tile.getBoundingClientRect().top - bottom),
      };
    });
    // The line under the tabs is one pixel.
    expect(Math.abs(room.below - room.above)).toBeLessThanOrEqual(1);
  },
);

test("opens the workspaces on the sheet's margins", { tag: "@phone" }, async ({ page, node }) => {
  await page.goto(node.orgPath);
  await page.getByRole("button", { name: /^Switch workspace/u }).click();
  await checkTaskSurface(page.getByRole("dialog"));
});

test("scrolls the workspaces with a finger", { tag: "@phone" }, async ({ page, node }) => {
  await patchJson<{ organisations: Array<{ readonly id: string }> }>(page, "**/api/me", (json) => {
    const [first] = json.organisations;
    if (first === undefined) throw new Error("no organisation");
    for (let index = 10; index < 40; index += 1)
      json.organisations.push({ ...first, id: `${first.id.slice(0, -2)}${index}` });
  });
  await page.route("**/api/orgs/*/projects", (route) =>
    route.request().url().includes(node.org)
      ? route.continue()
      : route.fulfill({ json: { projects: [], cursor: null } }),
  );
  await page.goto(node.orgPath);
  await page.getByRole("button", { name: /^Switch workspace/u }).tap();
  const sheet = page.getByRole("dialog", { name: "Switch workspace" });
  const last = sheet.getByRole("button", { name: "New organisation" });
  await expect(last).toBeAttached();
  await waitUntilSettled(page);
  await expect(last).not.toBeInViewport();
  const { width = 0, height = 0 } = page.viewportSize() ?? {};
  const touch = touchOn(await page.context().newCDPSession(page));
  await expect(async () => {
    await touch("touchStart", width / 2, height - 150);
    for (let up = 25; up <= 500; up += 25) await touch("touchMove", width / 2, height - 150 - up);
    await touch("touchEnd");
    await expect(last).toBeInViewport({ timeout: 100 });
  }).toPass({ timeout: 10_000 });
  await last.tap();
  await expect(sheet).toHaveCount(0);
  await expect(page.getByRole("dialog", { name: "New organisation" })).toBeVisible();
});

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
  Members: [(node) => `${node.orgPath}/members`, "**/api/memberships?*"],
  Roles: [(node) => `${node.orgPath}/roles`, "**/api/orgs/*/roles"],
  "Node people": [() => "/node/people", "**/api/people"],
  "Node roles": [() => "/node/roles", "**/api/node/roles"],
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
