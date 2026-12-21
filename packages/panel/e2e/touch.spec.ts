/**
 * The touch contract on every touchscreen project: a phone and a tablet. Each main screen keeps a 44 px hit area for every visible control (see touch.ts), and its
 * compact controls keep their 32 px paint.
 */
import { expect, type Page } from "@playwright/test";

import { checkCompactControls } from "./compact.ts";
import {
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
  await expectNoMisses(page, "state menu", "[role=menu]");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);

  await page.goto(node.projectPath);
  await waitUntilSettled(page);
  // The desktop customizes a project from its icon too; a phone from its menu.
  if ((page.viewportSize()?.width ?? 0) < 768) {
    await page.getByRole("button", { name: "Actions for survival" }).click();
    await page.getByRole("menuitem", { name: "Customize…" }).click();
  } else {
    await page
      .getByRole("button", { name: /^Customize /u })
      .first()
      .click();
  }
  await expect(page.getByRole("dialog")).toBeVisible();
  await waitUntilSettled(page);
  await expectNoMisses(page, "customize dialog", "[role=dialog]");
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
  await checkScreens(page, serverScreens(node).slice(3, 5));
});

test("gives a server's other tabs 44px targets", { tag: "@touch" }, async ({ page, node }) => {
  await checkScreens(page, serverScreens(node).slice(5));
});

test(
  "gives a folder and a file being changed 44px targets",
  { tag: "@touch" },
  async ({ page, node }) => {
    await manageKeys(page);
    // A pin too, so the explorer's filters take a row of their own.
    await patchJson<{ files: Array<unknown> }>(page, "**/v1/me/pins", (json) => {
      json.files = [{ unitId: node.paper, path: "/data/eula.txt" }];
    });
    await checkScreens(page, [["folder", `${node.paperPath}/files?path=%2Fdata%2Flogs`]]);
    await openChangedFile(page, node);
    await waitUntilSettled(page);
    await expectNoMisses(page, "changed file");
    if ((page.viewportSize()?.width ?? 0) >= 768) return;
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
