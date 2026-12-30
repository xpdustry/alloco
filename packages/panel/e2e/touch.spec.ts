import { expect, type Page } from "@playwright/test";

import { checkCompactControls } from "./compact.ts";
import {
  boxOf,
  manageKeys,
  openChangedFile,
  setSimulatedKeyboardHeight,
  type WorkerNode,
  patchJson,
} from "./harness.ts";
import { probeTouch } from "./touch.ts";
import { test, waitUntilSettled } from "./visualHelpers.ts";

const expectNoMisses = async (page: Page, what: string, within?: string) => {
  const { targets, misses } = await probeTouch(page, within === undefined ? {} : { within });
  expect.soft(misses, what).toEqual([]);
  if (within !== undefined)
    expect(targets.main + targets.chrome + targets.sidebar).toBeGreaterThan(0);
};

const checkScreens = async (page: Page, screens: ReadonlyArray<readonly [string, string]>) => {
  for (const [name, path] of screens) {
    await page.goto(path);
    await waitUntilSettled(page);
    await checkCompactControls(page);
    await expectNoMisses(page, `${name} (${path})`);
  }
};

const mintToken = async (node: WorkerNode, name: string) => {
  const { token } = await node.call<{ readonly token: { readonly id: string } }>(
    "POST",
    "/api/me/tokens",
    { name, grants: [{ scope: `org:${node.org}`, permission: "files.read" }], expiresAt: null },
  );
  return token.id;
};

const PROJECT_TABS = ["builds", "volumes", "variables", "network", "access", "history"];
const SERVER_TABS = ["console", "files", "backups", "variables", "volumes", "settings", "network"];

const projectScreens = (node: WorkerNode) => [
  ["project", node.projectPath] as const,
  ...PROJECT_TABS.map((tab) => [`project ${tab}`, `${node.projectPath}/${tab}`] as const),
];

const serverScreens = (node: WorkerNode) => [
  ["server", node.paperPath] as const,
  ...SERVER_TABS.map((tab) => [`server ${tab}`, `${node.paperPath}/${tab}`] as const),
  ["server access", `${node.paperPath}/access`] as const,
  ["server history", `${node.paperPath}/history`] as const,
];

test("emulates the project's pointers", { tag: "@touch" }, async ({ page, node }) => {
  await page.goto(node.orgPath);
  const pointers = await page.evaluate(() => ({
    coarse: matchMedia("(pointer: coarse)").matches,
    anyFine: matchMedia("(any-pointer: fine)").matches,
    hover: matchMedia("(hover: hover)").matches,
  }));
  expect(pointers).toEqual({ coarse: true, anyFine: false, hover: false });
});

test("gives an open menu and dialog 44px targets", { tag: "@touch" }, async ({ page, node }) => {
  await page.goto(node.orgPath);
  await waitUntilSettled(page);
  await page.getByRole("button", { name: /^Filter by state/u }).click();
  await expect(page.getByRole("menu")).toBeVisible();
  await waitUntilSettled(page);
  await expectNoMisses(page, "state menu", "[role=menu]");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);

  await page.goto(node.projectPath);
  await waitUntilSettled(page);
  // A phone customizes a project from its menu.
  await page.getByRole("button", { name: "Actions for survival" }).click();
  await page.getByRole("menuitem", { name: "Customize…" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await waitUntilSettled(page);
  await expectNoMisses(page, "customize dialog", "[role=dialog]");
});

test("gives the sheets of a header 44px targets", { tag: "@touch" }, async ({ page, node }) => {
  for (const [path, opener] of [
    [node.orgPath, /^Switch workspace/u],
    [node.orgPath, /^Notifications/u],
    [node.projectPath, /^Switch workspace/u],
    [node.paperPath, /^Switch server/u],
  ] as const) {
    await page.goto(path);
    await waitUntilSettled(page);
    await page.getByRole("button", { name: opener }).click();
    const sheet = page.getByRole("dialog");
    await expect(sheet).toBeVisible();
    if (opener.source !== "^Notifications")
      await expect(sheet.getByRole("link").first()).toBeVisible();
    await waitUntilSettled(page);
    await expectNoMisses(page, `${opener.source} on ${path}`, "[role=dialog]");
  }
});

test("gives the dock's places 44px targets", { tag: "@touch" }, async ({ page, node }) => {
  await checkScreens(page, [
    ["fleet", node.orgPath],
    ["activity", `${node.orgPath}/history`],
    ["settings", "/settings"],
  ]);
});

test("gives a project's first tabs 44px targets", { tag: "@touch" }, async ({ page, node }) => {
  await checkScreens(page, projectScreens(node).slice(0, 4));
});

test("gives a project's other tabs 44px targets", { tag: "@touch" }, async ({ page, node }) => {
  await checkScreens(page, projectScreens(node).slice(4));
});

test("gives a server's first tabs 44px targets", { tag: "@touch" }, async ({ page, node }) => {
  await checkScreens(page, serverScreens(node).slice(0, 3));
});

test("gives a server's middle tabs 44px targets", { tag: "@touch" }, async ({ page, node }) => {
  await patchJson<{ backups: Array<{ includesManagedFiles: boolean }> }>(
    page,
    "**/api/**/backups*",
    ({ backups }) => {
      for (const backup of backups) backup.includesManagedFiles = true;
    },
  );
  await checkScreens(page, serverScreens(node).slice(3, 5));
});

test(
  "unfolds a long variable from its text, clear of its menu",
  { tag: "@touch" },
  async ({ page, node }) => {
    const long = (words: string) => `${words} `.repeat(12).trim();
    const row = (id: string, key: string, value: string) => ({
      id: `var_${id}`,
      key,
      kind: "value",
      revision: 1,
      value,
      createdAt: "2026-01-01T00:00:00Z",
    });
    await page.route(`**/api/units/${node.paper}/variables`, (route) =>
      route.fulfill({
        json: {
          cursor: "1:1",
          variables: [
            row("examp1", "JAVA_OPTS", long("-Xms1g -XX:+UseG1GC")),
            row("examp2", "A_NAME_THAT_IS_TOO_LONG".repeat(3), long("-Xmx2g")),
          ],
        },
      }),
    );
    await page.goto(`${node.paperPath}/variables`);
    const folded = page.getByRole("button", { name: "Expand JAVA_OPTS value" });
    await expect(folded).toBeVisible();
    await waitUntilSettled(page);
    await expectNoMisses(page, "long variables");
    const before = await boxOf(folded);
    await folded.tap();
    const opened = page.getByRole("button", { name: "Collapse JAVA_OPTS value" });
    await waitUntilSettled(page);
    expect((await boxOf(opened)).height).toBeGreaterThan(before.height);
    await expectNoMisses(page, "an unfolded variable");
    await opened.tap();
    await waitUntilSettled(page);
    expect((await boxOf(folded)).height).toBe(before.height);
  },
);

test("gives a server's other tabs 44px targets", { tag: "@touch" }, async ({ page, node }) => {
  await checkScreens(page, serverScreens(node).slice(5));
});

test(
  "gives a folder and a file being changed 44px targets",
  { tag: "@touch" },
  async ({ page, node }) => {
    await manageKeys(page);
    await patchJson<{ pins: { files: Array<unknown> } }>(page, "**/api/me", (json) => {
      json.pins.files = [{ unitId: node.paper, path: "/data/eula.txt" }];
    });
    await checkScreens(page, [["folder", `${node.paperPath}/files?path=%2Fdata%2Flogs`]]);
    await openChangedFile(page, node);
    await waitUntilSettled(page);
    await expectNoMisses(page, "changed file");
    await setSimulatedKeyboardHeight(page, 400);
    await expect(page.getByRole("toolbar", { name: "Typing keys" })).toBeVisible();
    await expectNoMisses(page, "file being typed in");
  },
);

test(
  "gives organisation settings' first tabs 44px targets",
  { tag: "@touch" },
  async ({ page, node }) => {
    await checkScreens(
      page,
      ["members", "roles", "budget"].map(
        (tab) => [`organisation ${tab}`, `${node.orgPath}/${tab}`] as const,
      ),
    );
  },
);

test(
  "gives organisation settings' other tabs 44px targets",
  { tag: "@touch" },
  async ({ page, node }) => {
    await checkScreens(
      page,
      ["integrations", "settings"].map(
        (tab) => [`organisation ${tab}`, `${node.orgPath}/${tab}`] as const,
      ),
    );
  },
);

test("gives the node's first tabs 44px targets", { tag: "@touch" }, async ({ page }) => {
  await checkScreens(
    page,
    ["health", "people", "roles", "system"].map((tab) => [`node ${tab}`, `/node/${tab}`] as const),
  );
});

test(
  "gives the node's other tabs, recipes and account 44px targets",
  { tag: "@touch" },
  async ({ page }) => {
    await checkScreens(page, [
      ...["logs", "history"].map((tab) => [`node ${tab}`, `/node/${tab}`] as const),
      ["recipes", "/node/recipes"],
      ["account", "/account"],
    ]);
  },
);

test("sorts several tokens by touch and by keyboard", { tag: "@touch" }, async ({ page, node }) => {
  const names = ["sort-a", "sort-b"].map((name) => `${name}-${Date.now().toString(36)}`);
  const [first = "", second = ""] = names;
  const minted: Array<string> = [];
  try {
    for (const name of names) minted.push(await mintToken(node, name));
    await page.goto("/account");
    await waitUntilSettled(page);
    await expectNoMisses(page, "account with several tokens");

    const table = page.getByRole("table", { name: "Agent tokens" });
    await table.getByRole("button", { name: "Name", exact: true }).scrollIntoViewIfNeeded();
    for (const name of ["Name", "Last used", "Expires"])
      await expect(table.getByRole("button", { name, exact: true })).toBeInViewport({ ratio: 1 });
    const ordered = async () =>
      (await table.getByRole("row").allTextContents()).flatMap((text) =>
        names.filter((name) => text.includes(name)),
      );
    const byName = table.getByRole("columnheader", { name: "Name", exact: true });
    await byName.getByRole("button").tap();
    await expect(byName).toHaveAttribute("aria-sort", "ascending");
    await expect.poll(ordered).toEqual([first, second]);
    await byName.getByRole("button").press("Enter");
    await expect(byName).toHaveAttribute("aria-sort", "descending");
    await expect.poll(ordered).toEqual([second, first]);
  } finally {
    for (const id of minted) await node.call("DELETE", `/api/me/tokens/${id}`);
  }
});

test("offers no sorting for a single token", { tag: "@touch" }, async ({ page, node }) => {
  const id = await mintToken(node, "sort-alone");
  await page.route("**/api/me/tokens", async (route) => {
    const answer = await route.fetch();
    const { tokens, ...rest }: { tokens: ReadonlyArray<unknown> } = await answer.json();
    await route.fulfill({ response: answer, json: { ...rest, tokens: tokens.slice(0, 1) } });
  });
  try {
    await page.goto("/account");
    const table = page.getByRole("table", { name: "Agent tokens" });
    await expect(table.locator("[data-token-row]")).toHaveCount(1);
    await expect(table.locator("thead").getByRole("button")).toHaveCount(0);
  } finally {
    await node.call("DELETE", `/api/me/tokens/${id}`);
  }
});

test(
  "gives open roles, people and a role's sheet 44px targets",
  { tag: "@touch" },
  async ({ page, node }) => {
    const open = async (path: string, name: RegExp) => {
      await page.goto(path);
      await waitUntilSettled(page);
      await page.locator("main").getByRole("button", { name, expanded: false }).first().click();
      await waitUntilSettled(page);
    };
    await open(`${node.orgPath}/roles`, /^Operator/u);
    await expectNoMisses(page, "open role");
    await page.getByRole("button", { name: "New role" }).click();
    await expect(page.getByRole("dialog").getByRole("tree")).toBeVisible();
    await waitUntilSettled(page);
    await expectNoMisses(page, "new role", "[role=dialog]");
    await open(`${node.orgPath}/members`, /admin/u);
    await expectNoMisses(page, "open member");
    await open("/node/people", /admin was added$/u);
    await expectNoMisses(page, "open person");
  },
);
