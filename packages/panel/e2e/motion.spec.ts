import { expect, type Locator, type Page } from "@playwright/test";

import { pressEach } from "./appear.ts";
import {
  holdForever,
  holdLonger,
  holdRoute,
  isCompactViewport,
  manageKeys,
  openChangedFile,
  patchJson,
  pathOf,
  test,
  type WorkerNode,
  withToken,
} from "./harness.ts";
import { INTERRUPTIONS, motionOf, movesOf, scrollingOf, shiftsOf } from "./motion.ts";
import { stepsAnimations } from "./steps.ts";
import { atRest, waitUntilSettled } from "./visualHelpers.ts";
import type { Schemas } from "./wire.ts";

test.beforeEach(({ page }) => stepsAnimations(page));

const TRIGGERS =
  "button[aria-expanded]:not([aria-haspopup], [role=combobox], [disabled]), [role=treeitem][aria-expanded]";

/** Once a dialog, and what opens in it, has come to rest. */
const shown = async (dialog: Locator) => {
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('[data-slot="waiting"]')).toHaveCount(0);
  await atRest(dialog);
};

/** Opens and closes `trigger`, and what is folded inside it, and says what moved badly. */
const checkFold = async (trigger: Locator, where: string, seen: Set<string>) => {
  const name = await trigger.evaluate(
    (button) => button.getAttribute("aria-label") ?? button.textContent?.trim().slice(0, 40) ?? "",
  );
  const label = `${where}: ${name}`;
  const wasOpen = (await trigger.getAttribute("aria-expanded")) === "true";
  // Shut first, and still, for what is measured to start from rest.
  if (wasOpen) await motionOf(trigger);
  const opening = await motionOf(trigger);
  expect
    .soft(opening.issues, `${label} opening ${opening.path.map(Math.round).join(" ")}`)
    .toEqual([]);
  expect.soft(Math.abs(opening.travelled), `${label} unfolds something`).toBeGreaterThan(4);
  const panel = await trigger.getAttribute("aria-controls");
  if (panel !== null) await checkFolds(trigger.page().locator(`[id="${panel}"]`), label, seen);
  const closing = await motionOf(trigger);
  expect
    .soft(closing.issues, `${label} closing ${closing.path.map(Math.round).join(" ")}`)
    .toEqual([]);
  expect.soft(opening.travelled + closing.travelled, `${label} ends where it began`).toBeCloseTo(0);
  if (wasOpen) await motionOf(trigger);
};

/** One fold of each kind under `root`: rows that look alike fold alike. */
const checkFolds = async (root: Locator, where: string, seen: Set<string>) => {
  const all = root.locator(TRIGGERS).filter({ visible: true });
  const kinds = await all.evaluateAll((buttons) => buttons.map((button) => button.className));
  for (const [index, kind] of kinds.entries()) {
    if (seen.has(kind)) continue;
    seen.add(kind);
    await checkFold(all.nth(index), where, seen);
  }
};

const under = (path: string, tabs: ReadonlyArray<string>) => [
  path,
  ...tabs.map((tab) => `${path}/${tab}`),
];

const AREAS: Readonly<Record<string, (node: WorkerNode) => ReadonlyArray<string>>> = {
  "the fleet, activity and recipes": (node) => [
    node.orgPath,
    `${node.orgPath}/history`,
    "/recipes",
    `/recipes/${node.recipe}`,
  ],
  "a project": (node) =>
    under(node.projectPath, ["builds", "volumes", "variables", "network", "access", "history"]),
  "a server": (node) =>
    under(node.paperPath, ["network", "backups", "variables", "volumes", "settings", "history"]),
  "the settings": (node) => [
    `${node.orgPath}/budget`,
    `${node.orgPath}/members`,
    `${node.orgPath}/roles`,
    ...under("/node", ["people", "roles", "system", "logs", "history"]),
  ],
};

/** What the seed never shows: a repeated action, a failed check, crashed servers and alerts. */
const showTrouble = async (page: Page) => {
  await patchJson<{ entries: Array<Schemas["HistoryEntry"]> }>(page, "**/api/history?*", (json) => {
    const last = json.entries[0];
    if (last === undefined) return;
    const again = (n: number): Schemas["HistoryEntry"] => ({
      ...last,
      id: `${last.id.slice(0, -1)}${n}`,
      actor: "token:tok_1",
      actorName: { name: "agent", ownerName: "admin" },
      verb: "secret.revealed",
      detail: { key: "TOKEN" },
      operationId: null,
    });
    json.entries.unshift(again(1), again(2), again(3));
  });
  await patchJson<Schemas["NodeHealthSnapshot"]>(page, "**/api/node/health", ({ report }) => {
    const [first] = report.checks;
    if (first !== undefined)
      Object.assign(first, {
        status: "report",
        fix: [{ text: "Free some." }, { text: "Try again." }],
      });
  });
  await patchJson<{ units: Array<Schemas["Unit"]> }>(
    page,
    "**/api/projects/*/units",
    ({ units }) => {
      for (const unit of units) unit.observedState = "halted";
    },
  );
  await patchJson<Schemas["Notifications"]>(page, "**/api/notifications?*", (json) => {
    json.unseen = 2;
    json.alerts = ["1", "2"].map((n) => ({
      id: `alr_01m83gn9e8ef7bz15dxksj99s${n}`,
      kind: "backup_failed",
      severity: "warning",
      scope: "node",
      subject: "volume:vol_01m83gn9e8ef7bz15dxksj99sv",
      summary: `Backup ${n} failed.`,
      detail: {},
      occurrences: 1,
      raisedAt: "2026-12-09T12:00:00.000Z",
      lastRaisedAt: "2026-12-09T12:00:00.000Z",
      acknowledgedAt: null,
      acknowledgedBy: null,
      resolvedAt: null,
    }));
  });
};

/** Two domains on the seeded map server, for `run` alone. */
const withDomains = async (node: WorkerNode, run: () => Promise<void>) => {
  const unit = `/api/units/${node.map}`;
  const port = await node.call<{ id: string }>("POST", `${unit}/ports`, {
    containerPort: 8182,
    protocol: "tcp",
    http: true,
  });
  const names = ["one.example.org", "two.example.org"];
  try {
    for (const hostname of names)
      await node.call("POST", `${unit}/domains`, { portId: port.id, hostname });
    await run();
  } finally {
    const { domains } = await node.call<Schemas["DomainList"]>("GET", `${unit}/domains`);
    for (const domain of domains.filter((each) => names.includes(each.hostname)))
      await node.call("DELETE", `${unit}/domains/${domain.id}`);
    await node.call("DELETE", `${unit}/ports/${port.id}`);
  }
};

for (const motion of ["no-preference", "reduce"] as const) {
  test.describe(motion === "reduce" ? "with reduced motion" : "in motion", () => {
    test.use({ reducedMotion: motion });
    test.beforeEach(async ({ page }) => {
      if (isCompactViewport(page)) await page.setViewportSize({ width: 390, height: 844 });
    });

    // Without motion a fold opens in one step whatever it holds, so one area stands for the rest.
    const areas = Object.entries(AREAS).filter(
      ([area]) => motion !== "reduce" || area === "a server",
    );
    for (const [area, screens] of areas) {
      test(`folds calmly on ${area}`, { tag: "@mobile" }, async ({ page, node }) => {
        // Opens every fold of an area.
        test.slow();
        const seen = new Set<string>();
        // Late enough to land in a fold that is still opening.
        await page.route("**/api/operations/*", async (route) => {
          await new Promise((resolve) => setTimeout(resolve, 150));
          await route.continue();
        });
        for (const path of screens(node)) {
          await page.goto(path);
          await waitUntilSettled(page);
          await checkFolds(page.getByRole("main"), path, seen);
          const operations = page.getByRole("button", { name: "Operations", exact: true });
          if (!(await operations.isVisible())) continue;
          await operations.click();
          await waitUntilSettled(page);
          await checkFolds(page.getByRole("main"), `${path} operations`, seen);
        }
      });
    }

    test("keeps the budget dialog under the hand", { tag: "@mobile" }, async ({ page, node }) => {
      await page.goto(`${node.orgPath}/budget`);
      await page.getByRole("button", { name: "Edit budget" }).click();
      const dialog = page.getByRole("dialog", { name: "Edit budget" });
      const cpu = dialog.getByRole("group", { name: "CPU" });
      await shown(dialog);
      if ((await cpu.getByRole("checkbox").getAttribute("aria-checked")) !== "true")
        await cpu.getByRole("checkbox").click();
      const steps = [
        cpu.getByRole("checkbox"),
        ...["0.25", "32", "0.25"].map((stop) =>
          cpu.locator("button").filter({ hasText: new RegExp(`^${stop}$`, "u") }),
        ),
      ];
      for (const step of steps) {
        const { issues, travelled } = await motionOf(step, "dialog");
        expect.soft([issues, travelled], "crossing the limit").toEqual([[], 0]);
      }
      const servers = dialog
        .getByRole("group", { name: /new budget/u })
        .getByRole("button")
        .first();
      for (const act of ["opening", "closing"])
        expect.soft((await motionOf(servers, "dialog")).issues, `servers ${act}`).toEqual([]);
    });

    test("keeps a dialog in a window that shrinks", async ({ page, node }) => {
      await page.setViewportSize({ width: 1230, height: 1060 });
      await page.goto(`${node.orgPath}/budget`);
      await page.getByRole("button", { name: "Edit budget" }).click();
      const dialog = page.getByRole("dialog", { name: "Edit budget" });
      await shown(dialog);
      for (const height of [340, 700, 1060]) {
        await page.setViewportSize({ width: 1230, height });
        await waitUntilSettled(page);
        const box = await dialog.boundingBox();
        expect.soft(box?.y, `top at ${height}px`).toBeGreaterThanOrEqual(0);
        expect
          .soft((box?.y ?? 0) + (box?.height ?? 0), `foot at ${height}px`)
          .toBeLessThanOrEqual(height);
      }
    });

    test("slides a sheet in and out though it is mounted to open", async ({ page, node }) => {
      await page.goto(`${node.orgPath}/roles`);
      // The browser says so itself, on whichever frame a sheet, or the copy that leaves, sets off.
      await page.evaluate(() => {
        const seen = new Set<string>();
        Object.assign(globalThis, { seen });
        document.addEventListener("transitionrun", ({ target, propertyName }) => {
          if (!(target instanceof Element && target.matches('[data-slot="sheet-content"]'))) return;
          const leaves = target.matches("[data-ending-style], [aria-hidden]");
          seen.add(`${leaves ? "leaves" : "comes"} by ${propertyName}`);
        });
      });
      await page.getByRole("button", { name: "Details of Viewer" }).click();
      await shown(page.getByRole("dialog"));
      await expect(page.getByRole("dialog")).toHaveAttribute("data-slot", "sheet-content");
      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog")).toHaveCount(0);
      // The copy goes once it has moved, and none is left behind.
      await expect(page.locator('[data-slot="sheet-content"]')).toHaveCount(0);
      const seen = await page.evaluate(() => [
        ...(globalThis as unknown as { seen: ReadonlySet<string> }).seen,
      ]);
      expect(seen.toSorted()).toEqual(
        motion === "reduce"
          ? []
          : ["comes by opacity", "comes by translate", "leaves by opacity", "leaves by translate"],
      );
    });

    test("keeps the sidebar's page in step", async ({ page, node }) => {
      await page.goto(node.orgPath);
      await waitUntilSettled(page);
      const toggle = page.getByRole("button", { name: "Toggle Sidebar" }).first();
      const [closing, opening] = [await motionOf(toggle, "page"), await motionOf(toggle, "page")];
      expect.soft(closing.issues).toEqual([]);
      expect.soft(opening.issues).toEqual([]);
      expect(closing.travelled + opening.travelled).toBeCloseTo(0);
    });
  });
}

test.describe("in motion", () => {
  test.beforeEach(async ({ page }) => {
    if (isCompactViewport(page)) await page.setViewportSize({ width: 390, height: 844 });
  });

  test("folds calmly when something is wrong", { tag: "@mobile" }, async ({ page, node }) => {
    const seen = new Set<string>();
    await showTrouble(page);
    for (const path of [`${node.orgPath}/history`, "/node", node.orgPath]) {
      await page.goto(path);
      await waitUntilSettled(page);
      await checkFolds(page.getByRole("main"), path, seen);
    }
    await page
      .getByRole("button", { name: /notifications/iu })
      .first()
      .click();
    await shown(page.getByRole("dialog"));
    await checkFolds(page.getByRole("dialog"), "alerts", seen);
  });

  test("folds an open file's managed keys calmly @phone", async ({ page, node }) => {
    await manageKeys(page);
    await openChangedFile(page, node);
    await checkFolds(page.getByRole("main"), "managed keys", new Set());
  });

  test("folds a domain calmly", { tag: "@mobile" }, async ({ page, node }) => {
    await withDomains(node, async () => {
      await page.goto(`${node.mapPath}/network`);
      await waitUntilSettled(page);
      await checkFolds(page.getByRole("main"), "domains", new Set());
    });
  });

  test(
    "folds a role's sheet and an approval calmly",
    { tag: "@mobile" },
    async ({ page, node }) => {
      await page.goto(`${node.orgPath}/roles`);
      await page.getByRole("button", { name: "Details of Viewer" }).click();
      await shown(page.getByRole("dialog"));
      await checkFolds(page.getByRole("dialog"), "role", new Set());
      await withToken(node, async (path) => {
        await page.goto(`${path}?add=console.exec:${node.map}`);
        await waitUntilSettled(page);
        await checkFolds(page.getByRole("main"), "approval", new Set());
      });
    },
  );
});

const DIALOGS: ReadonlyArray<readonly [name: string, path: (node: WorkerNode) => string]> = [
  ["New build", (node) => `${node.projectPath}/builds`],
  ["Invite", (node) => `${node.paperPath}/access`],
  ["Add port", (node) => `${node.mapPath}/network`],
  ["New token", () => "/account"],
];

for (const [name, path] of DIALOGS) {
  test(`keeps the ${name} dialog in place while its content changes`, async ({ page, node }) => {
    await page.goto(path(node));
    await page.getByRole("button", { name, exact: true }).first().click();
    const dialog = page.getByRole("dialog");
    await shown(dialog);
    await checkFolds(dialog, name, new Set());
    const controls = dialog
      .locator(`${TRIGGERS}, button[aria-pressed], [role=checkbox], [role=radio]`)
      .filter({ visible: true });
    await expect(controls.first()).toBeVisible();
    const count = Math.min(await controls.count(), 8);
    for (let index = 0; index < count; index += 1) {
      const control = controls.nth(index);
      if ((await control.count()) === 0) break;
      const said = `${name}: ${(await control.textContent()) ?? ""}`;
      expect.soft((await motionOf(control, "dialog")).issues, said).toEqual([]);
    }
  });
}

test("ticks a box without moving its list", { tag: "@mobile" }, async ({ page, node }) => {
  await page.goto(`${node.orgPath}/settings`);
  await page.getByRole("button", { name: "Chosen recipes" }).click();
  const recipes = page.getByRole("list", { name: "Recipes" }).getByRole("checkbox");
  await expect(recipes.first()).toBeVisible();
  for (const press of ["ticking", "unticking"])
    expect.soft(await shiftsOf(recipes.first()), press).toEqual([]);
  // What is picked is listed under the choices, never above them.
  await page.goto(`${node.orgPath}/members`);
  await page.getByRole("button", { name: "Invite", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByText("Projects & servers", { exact: true }).click();
  const scopes = dialog.getByRole("group", { name: "Projects and servers" }).getByRole("checkbox");
  await expect(scopes.first()).toBeVisible();
  // Projects list first and their servers come after: the dialog makes room for them, which is
  // not a tick moving the list.
  await expect(dialog.getByText("Loading servers…")).toHaveCount(0);
  await shown(dialog);
  for (const press of ["ticking", "unticking"])
    expect.soft(await shiftsOf(scopes.first()), `${press} a scope`).toEqual([]);
});

const EVERYWHERE = { tag: ["@mobile", "@firefox"] };

const press = (name: string | RegExp) => async (page: Page) => {
  await page.getByRole("button", { name }).first().click();
  await shown(page.getByRole("dialog"));
};

const toNetworkStep = async (page: Page) => {
  await page.getByLabel("Find a source").fill("grafana/grafana");
  await page.getByRole("button", { name: /^Grafana/u }).click();
  await page.getByLabel("Name", { exact: true }).fill("grafana");
  const next = page.getByRole("button", { name: "Next", exact: true });
  await next.click();
  // By key, as the button still moves under a pointer while the step glides in.
  await page.getByRole("button", { name: "Customize resources & network" }).press("Enter");
  await expect(page.getByLabel("Volume name", { exact: true })).toBeVisible();
  await next.click();
  await expect(page.getByRole("heading", { name: "Network", level: 2 })).toBeAttached();
};

/** Where a choice brings fields, a mode replaces another, or rows come and go. */
const IN_PLACE: Readonly<
  Record<
    string,
    {
      readonly path: (node: WorkerNode) => string;
      /** Goes from the page to the dialog or the step in question. */
      readonly open?: (page: Page) => Promise<void>;
      /** Fewer means that the checks no longer reach what they check. */
      readonly least: number;
    }
  >
> = {
  "port ranges": { path: (node) => `${node.orgPath}/budget`, least: 6 },
  "an organisation's settings": { path: (node) => `${node.orgPath}/settings`, least: 4 },
  "a backup policy": {
    path: (node) => `${node.orgPath}/settings`,
    open: press("New policy"),
    least: 8,
  },
  "an invite": {
    path: (node) => `${node.orgPath}/members`,
    open: press(/^Invite$/u),
    least: 3,
  },
  "new public ports": {
    path: (node) => `${node.orgPath}/budget`,
    open: press("Add ports"),
    least: 2,
  },
  "a new port": {
    path: (node) => `${node.mapPath}/network`,
    open: press(/^Add port$/u),
    least: 5,
  },
  "a new variable": {
    path: (node) => `${node.paperPath}/variables`,
    open: press(/^Add/u),
    least: 2,
  },
  "the node's settings": { path: () => "/node/system", least: 4 },
  "the server wizard": { path: (node) => `${node.projectPath}/new`, least: 5 },
  "the server wizard's network step": {
    path: (node) => `${node.projectPath}/new`,
    open: toNetworkStep,
    least: 8,
  },
  "the recipe editor": { path: () => "/node/recipes/new", least: 8 },
};

for (const [where, { path, open, least }] of Object.entries(IN_PLACE))
  test(`moves in what a press brings on ${where}`, { tag: "@mobile" }, async ({ page, node }) => {
    await page.goto(path(node));
    await waitUntilSettled(page);
    await open?.(page);
    await atRest(page.locator("html"));
    const dialog = page.getByRole("dialog");
    const root = (await dialog.isVisible()) ? dialog : page.getByRole("main");
    const pressed = await pressEach(page, root, 30);
    expect(pressed.length, "controls pressed").toBeGreaterThanOrEqual(least);
    for (const { said, shown: atOnce } of pressed) expect.soft(atOnce, said).toEqual([]);
  });

const openPorts = async (page: Page, node: WorkerNode) => {
  await page.goto(`${node.orgPath}/budget`);
  await waitUntilSettled(page);
  return page.getByRole("button", { name: "Edit ports" });
};

test("keeps the focus where a button changes or goes", EVERYWHERE, async ({ page, node }) => {
  const edit = await openPorts(page, node);
  await edit.press("Enter");
  const done = page.getByRole("button", { name: "Done", exact: true });
  await expect(done).toBeFocused();
  await done.press("Enter");
  await expect(edit).toBeFocused();
  await press("Add ports")(page);
  const start = page.getByLabel("Start port", { exact: true });
  await start.fill("30000");
  await page.getByRole("button", { name: /^Next free/u }).press("Enter");
  await expect(start).toBeFocused();
});

test("goes on at the new half of a split range", EVERYWHERE, async ({ page, node }) => {
  await (await openPorts(page, node)).click();
  const lanes = page.getByRole("list", { name: "Port range draft" }).getByRole("listitem");
  await page.getByRole("button", { name: "Add ports", exact: true }).click();
  const last = () => lanes.last();
  await expect(last().getByLabel(/^Start port/u)).toBeFocused();
  const count = await lanes.count();
  await last()
    .getByRole("button", { name: /^Add a port to/u })
    .click();
  const split = last().getByRole("button", { name: /^Split/u });
  await expect(split).toBeEnabled();
  await split.press("Enter");
  await expect(lanes).toHaveCount(count + 1);
  await expect(last().getByLabel(/^Start port/u)).toBeFocused();
});

test("adds the last tier without shrinking the dialog", EVERYWHERE, async ({ page, node }) => {
  await page.goto(`${node.orgPath}/settings`);
  await waitUntilSettled(page);
  await press("New policy")(page);
  const dialog = page.getByRole("dialog");
  await shown(dialog);
  const chips = dialog.getByRole("button", { name: /^Add .* tier$/u });
  for (let left = await chips.count(); left > 1; left -= 1) await motionOf(chips.first(), "dialog");
  const { issues, path } = await motionOf(chips, "dialog");
  expect(issues, path.map(Math.round).join(" ")).toEqual([]);
});

test("moves in why a range cannot shrink", EVERYWHERE, async ({ page, node }) => {
  await (await openPorts(page, node)).click();
  const lane = page.getByRole("list", { name: "Port range draft" }).getByRole("listitem").first();
  await waitUntilSettled(page);
  const opening = await motionOf(lane.getByRole("button", { name: /^Remove a port/u }));
  await expect(lane.getByRole("status")).not.toBeEmpty();
  expect(opening.issues, opening.path.map(Math.round).join(" ")).toEqual([]);
  expect(opening.travelled).toBeGreaterThan(8);
});

test("keeps one move on each row, and none for many", EVERYWHERE, async ({ page }) => {
  await page.goto("/node/system");
  await waitUntilSettled(page);
  await page.getByRole("button", { name: "Add OTLP headers" }).click();
  const list = page.getByRole("list", { name: "OTLP headers" });
  await expect(list.getByLabel("Header 1, name")).toBeFocused();
  await waitUntilSettled(page);
  await list.getByLabel("Header 1, name").evaluate((input) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData(
      "text/plain",
      Array.from({ length: 30 }, (_, index) => `x-${index}=${index}`).join("\n"),
    );
    input.dispatchEvent(
      Object.defineProperty(
        new Event("paste", { bubbles: true, cancelable: true }),
        "clipboardData",
        { value: clipboardData },
      ),
    );
  });
  const last = list.getByLabel("Header 30, value");
  await expect(last).toBeFocused();
  await expect(last).toBeInViewport({ ratio: 1 });
  const add = page.getByRole("button", { name: "Add header", exact: true });
  const moving = await add.evaluate(async (button: HTMLElement) => {
    // A key that was held when the window lost the focus is not held any more.
    button.dispatchEvent(new KeyboardEvent("keydown", { key: "a", repeat: true, bubbles: true }));
    window.dispatchEvent(new Event("blur"));
    button.click();
    await new Promise(requestAnimationFrame);
    const rows = document.querySelector('ul[aria-label="OTLP headers"]');
    return rows?.parentElement?.getAnimations().length;
  });
  expect(moving, "one more row glides").toBe(1);
});

/** The last of the roles, at the end of the page: what it unfolds has no room. */
const lastRole = async (page: Page) => {
  await page.goto("/node/roles");
  await waitUntilSettled(page);
  return page.getByRole("main").locator("button[aria-expanded]").last();
};
const toTheEnd = (at: Locator) =>
  at.evaluate((each) => {
    const scroller = each.closest('[data-slot="scroll-area-viewport"]');
    scroller?.scrollTo(0, scroller.scrollHeight);
  });

test.describe("scrolls to what a press opens", () => {
  test("at the foot of the page", EVERYWHERE, async ({ page }) => {
    const last = await lastRole(page);
    await toTheEnd(last);
    const frames = await scrollingOf(last);
    expect(frames.at(-1)!.foot, "the foot of the fold").toBeGreaterThanOrEqual(-1);
    expect(Math.min(...frames.map(({ trigger }) => trigger)), "its trigger").toBeGreaterThan(-1);
    expect(movesOf(frames), "frames that moved").toBeGreaterThan(3);
    await last.click();
    await toTheEnd(last);
    const again = await scrollingOf(last);
    expect(again.at(-1)!.foot, "pressed again while it closes").toBeGreaterThanOrEqual(-1);
  });

  test("until its trigger is at the top", EVERYWHERE, async ({ page }) => {
    for (const width of isCompactViewport(page) ? [390] : [1440, 390]) {
      await page.setViewportSize({ width, height: 440 });
      await lastRole(page);
      const tall = page.getByRole("main").getByRole("button", { name: /^Node Admin/u });
      const frames = await scrollingOf(tall);
      expect(frames.at(-1)!.foot, "it is taller than the view").toBeLessThan(-1);
      expect(Math.min(...frames.map(({ trigger }) => trigger)), "its trigger").toBeGreaterThan(-1);
      // A group's title sticks above it on a phone.
      expect(frames.at(-1)!.trigger, "no room is left above").toBeLessThan(64);
      await expect(tall).toBeInViewport({ ratio: 1 });
      const hit = await tall.evaluate((each) => {
        const { left, top, width } = each.getBoundingClientRect();
        let hit = document.elementFromPoint(left + width / 2, top + 6);
        while (hit !== null && getComputedStyle(hit).position !== "sticky") hit = hit.parentElement;
        return hit === null || hit.contains(each) ? null : hit.textContent;
      });
      expect(hit, "nothing covers it").toBeNull();
    }
  });

  test("below one that still closes", EVERYWHERE, async ({ page }) => {
    if (!isCompactViewport(page)) await page.setViewportSize({ width: 1440, height: 560 });
    const last = await lastRole(page);
    const above = page.getByRole("main").getByRole("button", { name: /^Maintainer/u });
    await scrollingOf(above);
    await toTheEnd(last);
    await above.evaluate(async (each: HTMLElement) => {
      each.click();
      for (let frame = 0; frame < 14; frame += 1) {
        await new Promise(requestAnimationFrame);
        globalThis.stepAnimations(1000 / 60);
      }
    });
    const frames = await scrollingOf(last);
    expect(frames.at(-1)!.foot).toBeGreaterThanOrEqual(-1);
  });

  for (const again of [false, true])
    test(
      `clear of the unsaved changes that a choice brings${again ? ", made again as it closes" : ""}`,
      EVERYWHERE,
      async ({ page, node }) => {
        await page.setViewportSize({ width: isCompactViewport(page) ? 390 : 1280, height: 520 });
        // The entire fold must fit between its trigger and the unsaved pill.
        await patchJson<{ recipes: Array<Schemas["Recipe"]> }>(
          page,
          "**/api/recipes",
          ({ recipes }) => {
            recipes.splice(3);
          },
        );
        await page.goto(`${node.orgPath}/settings`);
        await waitUntilSettled(page);
        const chosen = page.getByRole("main").getByText("Chosen recipes", { exact: true });
        if (again) {
          await scrollingOf(chosen);
          await page
            .getByRole("main")
            .getByText("All recipes", { exact: true })
            .evaluate((each: HTMLElement) => each.click());
        }
        await chosen.evaluate((each) => each.scrollIntoView({ block: "end" }));
        await scrollingOf(chosen);
        const pill = page.locator("[data-unsaved-pill]");
        await expect(pill).toBeVisible();
        const gap = await chosen.evaluate((each) => {
          const panel = [...document.querySelectorAll('main [data-slot="disclosure-panel"]')].find(
            (at) => each.compareDocumentPosition(at) & Node.DOCUMENT_POSITION_FOLLOWING,
          );
          const top = document.querySelector("[data-unsaved-pill]")!.getBoundingClientRect().top;
          return top - panel!.getBoundingClientRect().bottom;
        });
        expect(gap).toBeGreaterThanOrEqual(0);
      },
    );

  test("with what loads while it opens", EVERYWHERE, async ({ page, node }) => {
    await page.setViewportSize({
      width: isCompactViewport(page) ? 390 : 1280,
      height: isCompactViewport(page) ? 540 : 420,
    });
    await page.route("**/api/operations/*", async (route) => {
      await new Promise((done) => setTimeout(done, 180));
      await route.continue();
    });
    await page.goto(`${node.paperPath}/history`);
    await waitUntilSettled(page);
    const last = page.getByRole("main").locator("button[aria-expanded]").last();
    await toTheEnd(last);
    await last.click();
    const panel = page.locator(`[id="${await last.getAttribute("aria-controls")}"]`);
    await expect(panel.locator('[data-slot="spinner"]')).toHaveCount(0);
    await waitUntilSettled(page);
    const covered = await panel.evaluate((each) => {
      const scroller = each.closest('[data-slot="scroll-area-viewport"]')!;
      const foot = Number.parseFloat(getComputedStyle(scroller).scrollPaddingBottom) || 0;
      return each.getBoundingClientRect().bottom - scroller.getBoundingClientRect().bottom + foot;
    });
    expect(covered).toBeLessThanOrEqual(1);
  });

  test("until the reader does anything", EVERYWHERE, async ({ page }) => {
    const last = await lastRole(page);
    const cuts = INTERRUPTIONS.map((by) => ({ by, after: 2 }));
    for (const cut of [{ by: "wheel", after: 0 }, ...cuts]) {
      await toTheEnd(last);
      const said = `${cut.by} after ${cut.after} moves`;
      expect.soft(movesOf(await scrollingOf(last, cut)), said).toBe(cut.after);
      await scrollingOf(last);
    }
  });

  for (const way of ["", " above a keyboard", " after a look at Git"]) {
    const typing = way === " above a keyboard";
    test(`clear of the wizard's footer${way}`, EVERYWHERE, async ({ page, node }) => {
      await page.setViewportSize({
        width: typing || isCompactViewport(page) ? 390 : 1280,
        height: typing ? 464 : 620,
      });
      await page.goto(`${node.projectPath}/new`);
      if (way === " after a look at Git") {
        await page.getByRole("button", { name: "Git repository" }).click();
        await page.getByRole("button", { name: "Back", exact: true }).click();
      }
      await toNetworkStep(page);
      if (typing)
        await page.evaluate(() => (document.documentElement.dataset["keyboard"] = "open"));
      await waitUntilSettled(page);
      const footer = page.locator(".wizard-footer").filter({ visible: true });
      for (const [name, list] of [
        ["Add variable", "Environment variables"],
        ["Add port", "Ports"],
      ] as const)
        for (let added = 0; added < 4; added += 1) {
          await scrollingOf(page.getByRole("button", { name, exact: true }));
          const row = page.getByRole("list", { name: list, exact: true }).locator("> li").last();
          const gap = await row.evaluate(
            (each, foot) => foot!.getBoundingClientRect().top - each.getBoundingClientRect().bottom,
            await footer.elementHandle(),
          );
          expect.soft(gap, `${name} ${added + 1}`).toBeGreaterThanOrEqual(-1);
        }
    });
  }

  test("in the list that starts to scroll", EVERYWHERE, async ({ page }) => {
    await lastRole(page);
    // Folds of a kind the panel has too few of: one that grows at once, inside a list that fits.
    await page.evaluate(() => {
      const list = document.createElement("div");
      list.style.cssText = "max-height:200px;overflow-y:auto";
      list.innerHTML = `<div style="height:150px"></div>
        <button aria-expanded="false" aria-controls="probe">Probe</button>
        <div id="probe" data-slot="disclosure-panel" hidden style="height:90px;transition:none"></div>`;
      document.querySelector("main [data-screen]")?.prepend(list);
      const button = list.querySelector("button");
      button?.addEventListener("click", () => {
        button.setAttribute("aria-expanded", "true");
        document.getElementById("probe")?.removeAttribute("hidden");
      });
    });
    const probe = page.getByRole("button", { name: "Probe" });
    const frames = await scrollingOf(probe);
    expect(frames.at(-1)!.foot, "its foot").toBeGreaterThanOrEqual(-1);
  });

  test("but not to what nobody opened", EVERYWHERE, async ({ page, refusals }) => {
    await page.setViewportSize({ width: isCompactViewport(page) ? 390 : 1280, height: 360 });
    const path = "/api/me/tokens";
    refusals.push({ method: "POST", path, status: 500 });
    const answer = Promise.withResolvers<void>();
    await page.route(`**${path}`, async (route) => {
      if (route.request().method() === "GET") return route.continue();
      await answer.promise;
      await route.fulfill({
        status: 500,
        json: { type: "about:blank", title: "It broke", status: 500, code: "internal_error" },
      });
    });
    await page.goto("/account");
    await press("New token")(page);
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Name", { exact: true }).fill("late");
    await waitUntilSettled(page);
    const scrolled = () =>
      dialog.evaluate((each) =>
        [each, ...each.querySelectorAll("*")]
          .filter(({ scrollHeight, clientHeight }) => scrollHeight > clientHeight + 1)
          .reduce((sum, { scrollTop }) => sum + scrollTop, 0),
      );
    await dialog.getByRole("button", { name: "Create token" }).click();
    const before = await scrolled();
    answer.resolve();
    const error = dialog.getByRole("alert");
    await expect(error).toBeAttached();
    await waitUntilSettled(page);
    await expect(error, "there is somewhere to scroll").not.toBeInViewport({ ratio: 1 });
    expect(await scrolled(), "a late error").toBe(before);
  });

  test("nor when everything unfolds", EVERYWHERE, async ({ page }) => {
    await page.goto("/account");
    await press("New token")(page);
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: "Custom permissions" }).click();
    const all = dialog.getByRole("button", { name: "Unfold all" });
    await expect(all).toBeVisible();
    await shown(dialog);
    expect(movesOf(await scrollingOf(all))).toBe(0);
  });

  test.describe("with reduced motion", () => {
    test.use({ reducedMotion: "reduce" });
    test("in one move", EVERYWHERE, async ({ page }) => {
      const last = await lastRole(page);
      await toTheEnd(last);
      const frames = await scrollingOf(last);
      expect(movesOf(frames)).toBe(1);
      expect(frames.at(-1)!.foot).toBeGreaterThanOrEqual(-1);
    });
  });
});

interface Look {
  /** The screen before is still up. */
  readonly held: boolean;
  readonly heading: string | null;
  readonly placeholder: boolean;
  /** Something on the screen itself still awaits its first read. */
  readonly loads: boolean;
  readonly tab: string;
  readonly crumb: string | null;
}

/** Looks at the screen on every frame from the first page on, and steps to places as links do. */
const watchScreens = async (page: Page) => {
  await page.addInitScript(() => {
    const seen = { looks: [] as Array<Look> };
    Object.assign(globalThis, { seen });
    const look = () => {
      const screen = document.querySelector("[data-screen]");
      const title = screen?.querySelector("[data-screen-title], header");
      seen.looks.push({
        held: screen?.getAttribute("aria-busy") === "true",
        heading: screen?.querySelector("h1")?.textContent ?? null,
        placeholder: (title?.querySelector("[data-slot=untitled]") ?? null) !== null,
        loads: (screen?.querySelector("[data-awaited]") ?? null) !== null,
        tab: document.title,
        crumb: document.querySelector("[data-slot=breadcrumb-list]")?.textContent ?? null,
      });
      requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  });
  type Seen = typeof globalThis & { readonly seen: { looks: Array<Look> } };
  return {
    step: (to: string) =>
      page.evaluate((href) => {
        const { seen } = globalThis as Seen;
        seen.looks = [];
        const link = Object.assign(document.createElement("a"), { href });
        link.dataset["link"] = "push";
        document.body.append(link);
        link.click();
        link.remove();
      }, to),
    looks: () => page.evaluate(() => (globalThis as Seen).seen.looks),
  };
};

const blanksIn = (looks: ReadonlyArray<Look>) =>
  looks.filter(({ heading, placeholder }) => heading === null || placeholder);

const later = (page: Page, url: string | RegExp, wait: number) =>
  page.route(url, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, wait));
    await route.continue();
  });

const READS = /\/api\/(?!events)/u;

/** Reads that no heading waits for. */
const UNNAMED = /\/api\/(?!events|(?:projects|units|recipes)\/[^/]+$)/u;

const settledOn = (page: Page) =>
  expect(page.locator("[data-screen]:not([aria-busy])")).toHaveCount(1);

/** Counts the view transitions, and keeps what the last one animated. */
const watchTransitions = (page: Page) =>
  page.addInitScript(() => {
    const start = document.startViewTransition.bind(document);
    const seen: Array<Promise<ReadonlyArray<string>>> = [];
    Object.assign(globalThis, { transitions: seen });
    document.startViewTransition = (...args) => {
      const transition = start(...args);
      seen.push(
        transition.ready.then(() => {
          const parts = document
            .getAnimations()
            .map(({ effect }) => (effect instanceof KeyframeEffect ? effect.pseudoElement : null))
            .filter((part): part is string => part?.startsWith("::view-transition") === true);
          return [...new Set(parts)].toSorted();
        }),
      );
      return transition;
    };
  });

const transitionsOf = (page: Page) =>
  page.evaluate(() =>
    Promise.all(
      (
        globalThis as typeof globalThis & {
          transitions: Array<Promise<ReadonlyArray<string>>>;
        }
      ).transitions,
    ),
  );

test.describe("navigates without a blank screen", { tag: ["@mobile", "@firefox"] }, () => {
  test.use({ reducedMotion: "no-preference" });

  const heading = (page: Page, name: string | RegExp) =>
    page.getByRole("main").getByRole("heading", { level: 1, name });

  test("keeps the screen before until the next one is ready", async ({ page, node }) => {
    await holdForever(page);
    const { step, looks } = await watchScreens(page);
    await page.goto(node.orgPath);
    await waitUntilSettled(page);
    await later(page, READS, 80);
    for (const [to, name] of [
      [node.projectPath, "survival"],
      [`${node.projectPath}/access`, "survival"],
      [`${node.paperPath}/variables`, /paper/u],
      [`${node.paperPath}/files`, /paper/u],
      [`${node.orgPath}/members`, "Members"],
      ["/recipes", "Recipes"],
      [node.orgPath, node.orgName],
    ] as const) {
      await step(to);
      await expect(heading(page, name)).toBeVisible();
      await settledOn(page);
      await expect
        .poll(async () => (await looks()).length, `${to} was looked at`)
        .toBeGreaterThan(0);
      const seen = await looks();
      expect.soft(blanksIn(seen), to).toEqual([]);
    }
  });

  test("waits for all that a screen loads first", async ({ page, node }) => {
    await holdForever(page);
    const { step, looks } = await watchScreens(page);
    await page.goto(node.orgPath);
    await waitUntilSettled(page);
    let before: string | RegExp = node.orgName;
    for (const [to, name] of [
      [node.projectPath, "survival"],
      [`${node.paperPath}/files`, /paper/u],
      ["/recipes", "Recipes"],
      [`${node.orgPath}/members`, "Members"],
    ] as const) {
      const letGo = await holdRoute(page, UNNAMED);
      await step(to);
      await expect(page.locator("[data-going]")).toBeAttached();
      await expect(heading(page, before)).toBeVisible();
      letGo();
      await expect(heading(page, name)).toBeVisible();
      await settledOn(page);
      const seen = await looks();
      expect.soft(blanksIn(seen), to).toEqual([]);
      expect
        .soft(
          seen.filter(({ loads }) => loads),
          `${to} shows nothing that loads`,
        )
        .toEqual([]);
      await page.unrouteAll({ behavior: "wait" });
      await waitUntilSettled(page);
      before = name;
    }
  });

  test("takes over what a server drawn ahead follows", async ({ page, node }) => {
    const followed = /\/api\/units\/[^/]+\/(?:console|metrics|runs)\b/u;
    const { step } = await watchScreens(page);
    await page.goto(node.projectPath);
    await waitUntilSettled(page);
    const asked: Array<string> = [];
    page.on("websocket", (socket) => asked.push(socket.url()));
    page.on("request", (request) => asked.push(request.url()));
    for (const to of [node.paperPath, `${node.paperPath}/console`]) {
      await step(to);
      await expect(heading(page, /paper/u)).toBeVisible();
      await waitUntilSettled(page);
    }
    const seen = asked.filter((url) => followed.test(url));
    expect(seen.length).toBeGreaterThan(0);
    expect(seen).toEqual([...new Set(seen)]);
  });

  test("runs the bar for a tab that only the search names", async ({ page, node }) => {
    await holdForever(page);
    const { step } = await watchScreens(page);
    await page.goto(`/node/recipes/${node.recipe}`);
    await waitUntilSettled(page);
    const letGo = await holdRoute(page, READS);
    await step(`/node/recipes/${node.recipe}?tab=revisions`);
    await expect(page.locator("[data-going]")).toBeAttached();
    letGo();
    await waitUntilSettled(page);
    await expect(page.locator("[data-going]")).toHaveCount(0);
  });

  test("does not call an organisation empty while its projects load", async ({ page, node }) => {
    const { step } = await watchScreens(page);
    await page.goto(node.orgPath);
    await waitUntilSettled(page);
    const letGo = await holdRoute(page, READS);
    await step(`${node.orgPath}/backups`);
    await expect(heading(page, "Backups")).toBeVisible();
    await expect(page.getByText("No projects")).toHaveCount(0);
    letGo();
    await waitUntilSettled(page);
    await expect(page.getByText("No projects")).toHaveCount(0);
  });

  test("leaves a kept draft to the screen on show", async ({ page, node }) => {
    await holdForever(page);
    const { step } = await watchScreens(page);
    const name = page.getByRole("dialog").getByRole("textbox", { name: "Name" });
    page.on("dialog", (dialog) => dialog.accept());
    await page.goto(`${node.orgPath}/backups`);
    await page.getByRole("button", { name: "New policy" }).click();
    await name.fill("kept-policy");
    await page.goto("/recipes");
    await waitUntilSettled(page);
    const letGo = await holdRoute(page, /\/backup-policies/u);
    await step(`${node.orgPath}/backups`);
    await expect(page.locator("[data-going]")).toBeAttached();
    await expect(page.locator("[data-rehearsal]")).toContainText("Backup policies");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.goBack();
    await expect(page).toHaveURL(/\/recipes$/u);
    letGo();
    await step(`${node.orgPath}/backups`);
    await expect(name).toHaveValue("kept-policy");
  });

  test("shows a screen again at once", async ({ page, node }) => {
    await holdForever(page);
    const { step, looks } = await watchScreens(page);
    await page.goto(node.orgPath);
    await waitUntilSettled(page);
    // The overview opens a console, whose socket Firefox reports when it is left while connecting.
    const paper = `${node.paperPath}/access`;
    for (const to of [node.projectPath, paper, node.orgPath]) {
      await step(to);
      await waitUntilSettled(page);
    }
    const letGo = await holdRoute(page, READS);
    for (const [to, name] of [
      [node.projectPath, "survival"],
      [paper, /paper/u],
    ] as const) {
      await step(to);
      await expect(heading(page, name)).toBeVisible();
      expect.soft(blanksIn(await looks()), to).toEqual([]);
    }
    letGo();
    await waitUntilSettled(page);
  });

  test("gives way to a placeholder when the node takes too long", async ({ page, node }) => {
    const { step, looks } = await watchScreens(page);
    await page.goto(node.orgPath);
    await waitUntilSettled(page);
    const letGo = await holdRoute(page, READS);
    await step(node.paperPath);
    await expect(page.locator("[data-screen] [data-slot=untitled]").first()).toBeVisible();
    await expect(page.locator("[data-going]")).toHaveCount(0);
    const held = (await looks()).filter((look) => look.held);
    expect(new Set(held.map((look) => look.heading))).toEqual(new Set([node.orgName]));
    letGo();
    await expect(heading(page, /paper/u)).toBeFocused();
  });

  test("names the next screen in the tab and the bar only once it is there", async ({
    page,
    node,
  }) => {
    await holdForever(page);
    const { step, looks } = await watchScreens(page);
    await page.goto(node.orgPath);
    await waitUntilSettled(page);
    for (const [to, name] of [
      [node.projectPath, "survival"],
      [node.paperPath, "paper"],
    ] as const) {
      const before = await page.title();
      const letGo = await holdRoute(page, READS);
      await step(to);
      await expect.poll(async () => (await looks()).some((look) => look.held)).toBe(true);
      letGo();
      await expect(page).toHaveTitle(new RegExp(name, "u"));
      await settledOn(page);
      const seen = await looks();
      const held = seen.filter((look) => look.held);
      expect(new Set(held.map(({ tab }) => tab))).toEqual(new Set([before]));
      expect(new Set(held.map(({ crumb }) => crumb)).size).toBe(1);
      expect(seen.map(({ tab }) => tab)).not.toContain("Projects - Alloco");
      expect(seen.map(({ tab }) => tab)).not.toContain("Servers - Alloco");
      await page.unrouteAll({ behavior: "wait" });
    }
  });

  test("shows only the last place asked for, and none after Back", async ({ page, node }) => {
    await holdForever(page);
    const { step, looks } = await watchScreens(page);
    await page.goto(node.orgPath);
    await waitUntilSettled(page);
    const letRead = await holdRoute(page, READS);
    await step(node.projectPath);
    const before = await looks();
    await step(`${node.paperPath}/access`);
    letRead();
    await expect(heading(page, /paper/u)).toBeVisible();
    const headings = [...before, ...(await looks())].map((each) => each.heading);
    expect(headings).not.toContain("survival");
    expect(new URL(page.url()).pathname).toContain("/servers/");

    const letGo = await holdRoute(page, /OrgScreen-[^/]*\.js/u);
    await step(`${node.orgPath}/members`);
    await expect(page.locator("[data-going]")).toBeAttached();
    await page.goBack();
    letGo();
    await page.waitForFunction(() =>
      performance.getEntriesByType("resource").some(({ name }) => name.includes("/OrgScreen-")),
    );
    await settledOn(page);
    await expect(heading(page, /paper/u)).toBeVisible();
    expect(new URL(page.url()).pathname).toContain("/servers/");
    expect((await looks()).map((each) => each.heading)).not.toContain("Members");
  });

  const FILE = "/data/server.properties";

  const openEditor = async (page: Page, node: { orgPath: string; paperPath: string }) => {
    const { step } = await watchScreens(page);
    await page.goto(node.orgPath);
    await waitUntilSettled(page);
    await step(`${node.paperPath}/files?file=${encodeURIComponent(FILE)}`);
    const editor = page.getByRole("textbox", { name: `Contents of ${FILE}` });
    await expect(editor).toBeVisible();
    await waitUntilSettled(page);
    const saved: Array<string> = [];
    page.on("request", (request) => {
      if (request.method() === "PUT") saved.push(request.url());
    });
    return { editor, saved };
  };

  // The editor inserts a line on the press itself, and would then save it.
  const typeAndSave = async (page: Page) => {
    await page.keyboard.press("Enter");
    await page.keyboard.type("lost");
    await page.keyboard.press("Control+s");
  };

  for (const way of ["a link", "Back"] as const) {
    test(`takes nothing on the screen that is left by ${way}`, async ({ page, node }) => {
      const { editor, saved } = await openEditor(page, node);
      const letGo = await holdRoute(page, READS);
      await editor.focus();
      const typesOn = await page.evaluate(
        ({ to, back }) => {
          const typing = () => document.activeElement?.closest("[data-slot=file-editor]") !== null;
          if (back)
            return new Promise<boolean>((resolve) => {
              globalThis.addEventListener("popstate", () => resolve(typing()), { once: true });
              history.back();
            });
          const link = Object.assign(document.createElement("a"), { href: to });
          link.dataset["link"] = "push";
          document.body.append(link);
          link.click();
          link.remove();
          return typing();
        },
        { to: `/node/recipes/${node.recipe}`, back: way === "Back" },
      );
      await typeAndSave(page);
      letGo();
      await waitUntilSettled(page);
      expect(typesOn).toBe(false);
      expect(saved).toEqual([]);
    });
  }

  test("takes nothing from what arrives late in a screen that is left", async ({ page, node }) => {
    const { step } = await watchScreens(page);
    await page.goto(node.orgPath);
    await waitUntilSettled(page);
    const letServer = await holdRoute(page, /ServerScreen-[^/]*\.js/u);
    const letRecipes = await holdRoute(page, /RecipeCatalogScreen-[^/]*\.js/u);
    const sent: Array<string> = [];
    page.on("request", (request) => {
      if (request.method() === "POST" && request.url().endsWith("/stop")) sent.push(request.url());
    });
    await step(node.paperPath);
    await expect(page.locator("[data-screen] [data-slot=untitled]").first()).toBeVisible();
    await settledOn(page);
    await page.evaluate(holdLonger);
    await step("/recipes");
    await expect(page.locator("[data-going]")).toBeAttached();
    letServer();
    const late = page
      .locator("[data-screen] button")
      .filter({ hasText: /^Stop$/u })
      .or(page.locator('[data-screen] button[aria-label^="Power actions"]'))
      .first();
    await expect(late).toBeAttached();
    const box = await late.boundingBox();
    if (box === null) throw new Error("The button is not on screen");
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    const focused = await late.evaluate((button: HTMLElement) => {
      button.focus();
      return document.activeElement === button;
    });
    await expect(page.locator("[data-going]")).toBeAttached();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    letRecipes();
    await expect(heading(page, "Recipes")).toBeVisible();
    expect(focused).toBe(false);
    expect(sent).toEqual([]);
  });

  test("takes nothing in a phone's editor on the way back to its folder", async ({
    page,
    node,
  }) => {
    test.skip(!isCompactViewport(page), "A desktop changes files at once.");
    const files = `${node.paperPath}/files`;
    const { step } = await watchScreens(page);
    await page.goto(files);
    await waitUntilSettled(page);
    await step(`${files}?file=${encodeURIComponent(FILE)}`);
    const editor = page.getByRole("textbox", { name: `Contents of ${FILE}` });
    await expect(editor).toBeVisible();
    await waitUntilSettled(page);
    await settledOn(page);
    await editor.focus();
    const saved: Array<string> = [];
    page.on("request", (request) => {
      if (request.method() === "PUT") saved.push(request.url());
    });
    const typesOn = await page.evaluate(
      () =>
        new Promise<boolean>((resolve) => {
          globalThis.addEventListener(
            "popstate",
            () => {
              const box = document.querySelector<HTMLElement>(
                "[data-slot=file-editor] .cm-content",
              );
              box?.focus();
              resolve(box !== null && document.activeElement === box);
            },
            { once: true },
          );
          history.back();
        }),
    );
    await typeAndSave(page);
    await expect(editor).toHaveCount(0);
    await waitUntilSettled(page);
    expect(typesOn).toBe(false);
    expect(saved).toEqual([]);
  });

  test("takes nothing in the section that is left, whose neighbours stay", async ({
    page,
    node,
  }) => {
    test.skip(isCompactViewport(page), "A phone's editor covers the tabs.");
    await holdForever(page);
    const { editor, saved } = await openEditor(page, node);
    const letGo = await holdRoute(page, /SettingsPanel-[^/]*\.js/u);
    const tab = (name: string) =>
      page.getByRole("navigation", { name: "Server sections" }).getByRole("link", { name });
    await tab("Settings").click();
    await expect(page).toHaveURL(/\/settings$/u);
    await expect(page.locator("[data-going]")).toBeAttached();
    await editor.click({ force: true }).catch(() => {});
    await typeAndSave(page);
    expect(await editor.textContent()).not.toContain("lost");
    await tab("Files").click();
    await expect(page).toHaveURL(/\/files/u);
    letGo();
    await waitUntilSettled(page);
    expect(saved).toEqual([]);
  });

  test("asks once for what cannot be read", async ({ page, node, refusals }) => {
    await page.goto(node.projectPath);
    await waitUntilSettled(page);
    const path = `/api/units/${node.paper}`;
    let asked = 0;
    refusals.push({ method: "GET", path, status: 403 });
    await page.route(`**${path}`, (route) => {
      asked += 1;
      return route.fulfill({ status: 403, json: {} });
    });
    await page
      .getByRole("main")
      .locator(`a[data-to*="${node.paper}"]`)
      .first()
      .click({ delay: 240 });
    await expect(page.getByRole("main").getByRole("alert").first()).toBeVisible();
    expect(asked).toBe(1);
  });

  test("leaves the page alone until someone asks for code that is gone", async ({
    page,
    node,
    refusals,
  }) => {
    const code = /GlobalDialogs-[^/]*\.js/u;
    let down = true;
    await page.route(code, (route) => {
      if (!down) return route.continue();
      refusals.push({ method: "GET", path: pathOf(route.request().url()), status: 503 });
      return route.fulfill({ status: 503, contentType: "text/javascript", body: "" });
    });
    let loads = 0;
    page.on("load", () => (loads += 1));
    const lost = page.waitForResponse(code);
    await page.goto(node.orgPath);
    await lost;
    await waitUntilSettled(page);
    await page.waitForTimeout(1_500);
    expect(loads).toBe(1);
    down = false;
    const again = page.waitForEvent("load");
    await page.getByRole("button", { name: "New project" }).first().click();
    await again;
    await waitUntilSettled(page);
    await page.getByRole("button", { name: "New project" }).first().click();
    await expect(page.getByRole("dialog", { name: "New project" })).toBeVisible();
  });

  test("recovers each place once, and does not reload in circles", async ({
    page,
    node,
    refusals,
  }) => {
    const { step } = await watchScreens(page);
    await page.goto(node.orgPath);
    await waitUntilSettled(page);
    let loads = 0;
    page.on("load", () => (loads += 1));
    await page.route(/(?:RecipeCatalogScreen|OrgScreen)-[^/]*\.js/u, (route) => {
      refusals.push({ method: "GET", path: pathOf(route.request().url()), status: 503 });
      return route.fulfill({ status: 503, contentType: "text/javascript", body: "" });
    });
    const notice = page.locator("main").getByText("This part of the panel did not load");
    let expected = 0;
    for (const to of ["/recipes", `${node.orgPath}/members`]) {
      expected += 1;
      await step(to);
      await expect.poll(() => loads).toBe(expected);
      await expect(notice).toBeVisible();
    }
    for (const to of ["/recipes", `${node.orgPath}/members`]) {
      await step(to);
      await expect(notice).toBeVisible();
      await page.waitForTimeout(1_000);
    }
    expect(loads).toBe(expected);
  });

  test("waits in the panel for a node that restarts, then goes on", async ({
    page,
    node,
    refusals,
  }) => {
    const { step } = await watchScreens(page);
    await page.goto(node.orgPath);
    await waitUntilSettled(page);
    let down = true;
    await page.route(/RecipeCatalogScreen-[^/]*\.js|\/$|\/recipes$/u, (route) => {
      if (!down || route.request().url().includes("/api/")) return route.continue();
      refusals.push({ method: "GET", path: pathOf(route.request().url()), status: 503 });
      return route.fulfill({ status: 503, contentType: "text/javascript", body: "" });
    });
    await step("/recipes");
    await expect(page.getByText("The node may be restarting.")).toBeVisible();
    await expect(page.locator("[data-slot=sidebar-wrapper]")).toBeVisible();
    const again = page.waitForEvent("load");
    down = false;
    await again;
    await expect(heading(page, "Recipes")).toBeVisible();
  });

  test("leaves the focus where someone moved it meanwhile", async ({ page, node }) => {
    await holdForever(page);
    await page.goto(node.projectPath);
    await waitUntilSettled(page);
    const letGo = await holdRoute(page, READS);
    await page.getByRole("main").locator(`a[data-to*="${node.paper}"]`).first().focus();
    await page.keyboard.press("Enter");
    await expect(page.locator("[data-going]")).toBeAttached();
    const chosen = page.locator("button:visible, a:visible").first();
    await chosen.focus();
    letGo();
    await expect(heading(page, /paper/u)).toBeVisible();
    await settledOn(page);
    await expect(chosen).toBeFocused();
  });

  test("remembers the organisation at the click", async ({ page, node }) => {
    await holdForever(page);
    const { step } = await watchScreens(page);
    await page.goto(node.orgPath);
    await waitUntilSettled(page);
    const other = "org_9kzmcc";
    await page.route(new RegExp(`/api/orgs/${other}/`, "u"), (route) =>
      route.fulfill({ json: { cursor: "0", projects: [] } }),
    );
    const letGo = await holdRoute(page, /OrgScreen-[^/]*\.js/u);
    await step(`/o/${other}/members`);
    await expect(page.locator("[data-going]")).toBeAttached();
    await step("/recipes");
    await expect(heading(page, "Recipes")).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem("alloco_last_org"))).toContain(other);
    letGo();
  });

  for (const motion of ["no-preference", "reduce"] as const) {
    test(`goes from one to the next with ${motion} motion`, async ({ page, node }) => {
      await page.emulateMedia({ reducedMotion: motion });
      await holdForever(page);
      await watchTransitions(page);
      const { step, looks } = await watchScreens(page);
      await page.goto(node.orgPath);
      await waitUntilSettled(page);
      await step(node.projectPath);
      await expect(heading(page, "survival")).toBeVisible();
      expect(await transitionsOf(page)).toEqual(
        motion === "reduce" || !isCompactViewport(page)
          ? []
          : [["::view-transition-new(screen)", "::view-transition-old(screen)"]],
      );
      expect(blanksIn(await looks())).toEqual([]);
    });
  }

  test("cuts under what floats over the screen", async ({ page, node }) => {
    await watchTransitions(page);
    const { step } = await watchScreens(page);
    await page.goto(`/node/recipes/${node.recipe}`);
    await waitUntilSettled(page);
    await page.evaluate(() => {
      const menu = Object.assign(document.createElement("div"), { popover: "manual" });
      menu.textContent = "Menu";
      document.body.append(menu);
      menu.showPopover();
    });
    await step(`/node/recipes/${node.recipe}?tab=revisions`);
    await expect(page.locator("main [data-section-nav] [aria-current]")).toHaveText(/Revisions/u);
    await step(node.orgPath);
    await expect(heading(page, node.orgName)).toBeVisible();
    expect((await transitionsOf(page)).flat()).toEqual([]);
  });

  test("never goes blank without view transitions", async ({ page, node }) => {
    await page.addInitScript(() =>
      Reflect.deleteProperty(Document.prototype, "startViewTransition"),
    );
    await holdForever(page);
    const { step, looks } = await watchScreens(page);
    await page.goto(node.orgPath);
    await waitUntilSettled(page);
    await later(page, READS, 100);
    await step(node.projectPath);
    await expect(heading(page, "survival")).toBeVisible();
    expect(blanksIn(await looks())).toEqual([]);
  });
});
