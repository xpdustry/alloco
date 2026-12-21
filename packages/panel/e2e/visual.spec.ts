/**
 * Deterministic visual regression checks against the fake node at desktop and portrait widths.
 * Covers overflow, surface consistency, reduced motion, and key pointer/touch interaction
 * contracts without brittle full-page OS font snapshots.
 */
import { expect, type CDPSession, type Page } from "@playwright/test";

import type { Schemas } from "../src/api/client.ts";
import { expectCompactTarget } from "./compact.ts";
import {
  boxOf,
  holdRoute,
  isCompactViewport,
  patchJson,
  setSimulatedKeyboardHeight,
} from "./harness.ts";
import {
  assertCleanLayout,
  assertSurfaceConsistency,
  checkTaskSurface,
  test,
  waitUntilSettled,
} from "./visualHelpers.ts";

const checkQuickFilter = async (page: Page, path: string) => {
  await page.goto(path);
  await waitUntilSettled(page);
  const group = page.locator("[data-quick-filter]:visible").first();
  const input = group.getByRole("textbox");
  await expect(input).toBeVisible();
  await page.keyboard.press("/");
  await expect(input).toBeFocused();
  const before = await boxOf(group);
  await input.fill("a");
  const clear = group.getByRole("button", { name: "Clear filter" });
  await expect(clear).toBeVisible();
  expect(await boxOf(group)).toEqual(before);
  const hits = await clear.evaluate((button) => {
    const touch = matchMedia("(pointer: coarse)").matches;
    const rect = button.getBoundingClientRect();
    const x = rect.x + rect.width / 2;
    const y = rect.y + rect.height / 2;
    const fieldEl = button.closest("[data-quick-filter]")?.querySelector("input");
    const radius = touch ? 21 : 13;
    const field = fieldEl?.getBoundingClientRect();
    return {
      clear: [-radius, radius].every(
        (d) =>
          button.contains(document.elementFromPoint(x + d, y)) &&
          button.contains(document.elementFromPoint(x, y + d)),
      ),
      text:
        field &&
        document.elementFromPoint(field.right - 1, y) === fieldEl &&
        [-radius, radius].every(
          (d) => document.elementFromPoint(field.left + field.width / 2, y + d) === fieldEl,
        ),
    };
  });
  expect(hits, path).toEqual({ clear: true, text: true });
  await clear.click();
  await expect(input).toBeFocused();
  await expect(input).toHaveValue("");
  expect(await boxOf(group)).toEqual(before);
  await input.fill("test");
  await input.press("Escape");
  await expect(input).toHaveValue("");
};

const touchOn =
  (session: CDPSession) =>
  (type: "touchStart" | "touchMove" | "touchEnd", x = 0, y = 0) =>
    session.send("Input.dispatchTouchEvent", {
      type,
      touchPoints: type === "touchEnd" ? [] : [{ x, y }],
    });

test(
  "keeps core screens overflow-free, aligned, and surface-consistent",
  { tag: "@mobile" },
  async ({ page, node }) => {
    for (const [name, path] of [
      ["project", node.projectPath],
      ["server-overview", node.serverPath],
    ] as const) {
      await page.goto(path);
      await waitUntilSettled(page);
      await assertCleanLayout(page, name);
      await assertSurfaceConsistency(page, name);
    }

    // Exercise the narrower width class in each project (1024px desktop, 320px portrait phone).
    const narrow = isCompactViewport(page)
      ? { width: 320, height: 710 }
      : { width: 1024, height: 900 };
    await page.setViewportSize(narrow);
    for (const [name, path] of [
      ["narrow-home", node.orgPath],
      ["narrow-server-settings", `${node.serverPath}/settings`],
      ["narrow-org-members", `${node.orgPath}/members`],
    ] as const) {
      await page.goto(path);
      await waitUntilSettled(page);
      await assertCleanLayout(page, `${name}-${narrow.width}`);
      await assertSurfaceConsistency(page, `${name}-${narrow.width}`);
    }
  },
);

test("keeps Fleet links, meter fills and selected views visible in forced colours", async ({
  page,
  node,
}) => {
  await page.emulateMedia({ forcedColors: "active" });
  await page.goto(node.orgPath);
  await waitUntilSettled(page);
  const links = page.locator("a [data-health]");
  await expect(links.first()).toBeVisible();
  for (const mark of [links.first(), page.locator("[data-usage-bar] > span").first()]) {
    expect(
      await mark.evaluate((el) => {
        const style = getComputedStyle(el);
        return (
          style.borderStyle !== "none" ||
          (style.backgroundColor !== "rgba(0, 0, 0, 0)" &&
            style.backgroundColor !== getComputedStyle(document.body).backgroundColor)
        );
      }),
    ).toBe(true);
  }
  const view = page.getByRole("group", { name: "Project view" });
  const active = view.getByRole("button", { pressed: true });
  const inactive = view.getByRole("button", { pressed: false });
  await page.keyboard.press("/");
  await expect(page.locator("[data-quick-filter]")).toHaveCSS("outline-style", "solid");
  await active.focus();
  await expect(active).toHaveCSS("outline-style", "solid");
  const background = await inactive.evaluate((el) => getComputedStyle(el).backgroundColor);
  await expect(active).not.toHaveCSS("background-color", background);
  await page.keyboard.press("Tab");
  await expect(inactive).toBeFocused();
  await expect(inactive).toHaveCSS("outline-style", "solid");
  await expect(active).not.toHaveCSS("background-color", background);
});

test("keeps the first project and server actions reachable with long names @mobile", async ({
  page,
  node,
}) => {
  if (isCompactViewport(page)) await page.setViewportSize({ width: 320, height: 710 });
  const name = `empty-${Date.now()}`.padEnd(64, "w");
  const org = await node.call<{ id: string }>("POST", "/v1/orgs", {
    name,
    budget: { cpuMillis: null, memoryMiB: null, diskMiB: null },
  });
  let project: { id: string } | undefined;
  try {
    await page.goto(node.orgPath);
    const phone = isCompactViewport(page);
    if (phone) await page.locator('[data-slot="sidebar-trigger"]').first().tap();
    const switcher = page.getByRole("button", { name: /^Switch organisation,/u });
    await switcher.click();
    await page.getByRole("menuitemradio", { name, exact: true }).click();
    if (phone) await expect(switcher).toBeHidden();
    else await expect(switcher).toHaveAccessibleName(`Switch organisation, ${name}`);
    const main = page.getByRole("main");
    await expect(main.getByText("No projects yet")).toBeVisible();
    await expect(main.getByRole("button", { name: "New project" }).last()).toBeInViewport();
    await assertCleanLayout(page, "empty organisation");
    project = await node.call<{ id: string }>("POST", `/v1/orgs/${org.id}/projects`, { name });
    await page.goto(`/o/${org.id}/projects/${project.id}`);
    await expect(main.getByText(`No servers in ${name}`)).toBeVisible();
    await expect(main.getByRole("button", { name: "New server" }).last()).toBeInViewport();
    await assertCleanLayout(page, "empty project");
  } finally {
    await page.goto("about:blank");
    if (project) await node.call("DELETE", `/v1/projects/${project.id}`);
    await node.call("DELETE", `/v1/orgs/${org.id}`);
  }
});

test("keeps local filters steady, clear targets separate, and 930px touch controls touch-sized @mobile", async ({
  page,
  node,
  isMobile,
}) => {
  if (!isMobile) {
    await checkQuickFilter(page, node.orgPath);
    return;
  }

  // A finger first at 930px: the input, not the width, sizes the row's controls.
  await page.setViewportSize({ width: 930, height: 840 });
  await page.goto(node.orgPath);
  await waitUntilSettled(page);
  const picker = page.getByRole("group", { name: "Project view" });
  const filter = page.locator("[data-quick-filter]");
  const menu = page.getByRole("button", { name: /Filter by state/u });
  await expect(filter).toHaveCSS("height", "44px");
  await expect(menu).toHaveCSS("height", "44px");
  const resting = await boxOf(picker);
  await menu.click();
  await page.getByRole("menuitem", { name: "Running", exact: true }).click();
  await expect(page.getByRole("button", { name: "Clear", exact: true })).toBeVisible();
  expect(await boxOf(picker)).toEqual(resting);
  const list = picker.getByRole("button", { name: "List view" });
  const position = await boxOf(list);
  await page.touchscreen.tap(
    position.x + position.width / 2,
    position.y + position.height / 2 + 20,
  );
  await expect(list).toHaveAttribute("aria-pressed", "true");

  // At 820px the source field wraps directly above Custom image.
  await page.setViewportSize({ width: 820, height: 900 });
  await checkQuickFilter(page, `${node.projectPath}/new`);
});

test("lists roles, keeps a long name and its button in its row, and unfolds and opens a role @mobile", async ({
  page,
  node,
  isMobile,
}) => {
  const name = "QA".padEnd(60, "x");
  await patchJson<{ roles: Schemas["Role"][] }>(page, "**/v1/orgs/*/roles", (json) => {
    const viewer = json.roles.find((role) => role.name === "Viewer");
    if (!viewer) throw new Error("Missing Viewer");
    // Eleven roles: the four built in, the long name, and six more.
    const extra = ["Builder", "Caretaker", "Deployer", "Keeper", "Moderator", "Watcher"];
    json.roles.push(
      ...[name, ...extra].map((each, index) => ({
        ...viewer,
        id: `rol_000000000000000000000000${30 + index}`,
        name: each,
        builtIn: false,
        holders: 0,
      })),
    );
  });
  const width = isMobile ? 390 : 1160;
  await page.setViewportSize({ width, height: 844 });
  await page.goto(`${node.orgPath}/roles`);
  const roles = page.getByRole("list", { name: "Roles" }).getByRole("listitem");
  await expect(roles).toHaveCount(11);
  await waitUntilSettled(page);
  // Patched in, the node holds no such role, so it is not the viewer's to edit: Details, its label
  // shown at any width.
  const open = page.getByRole("button", { name: `Details of ${name}` });
  await expect(open).toHaveText("Details");
  const item = roles.filter({ has: open });
  const fold = item.getByRole("button", { expanded: false });
  await expect(fold).toContainText(name);
  // Every row fits the screen, and the long name wraps inside its own rather than running out.
  for (const each of await roles.all()) {
    const box = await boxOf(each);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
  }
  expect(
    await fold.evaluate((button) =>
      Math.max(
        ...[...button.querySelectorAll("span")].map((span) => span.scrollWidth - span.clientWidth),
      ),
    ),
  ).toBeLessThanOrEqual(0);
  expect((await boxOf(open)).x + (await boxOf(open)).width).toBeLessThanOrEqual(width);
  await assertCleanLayout(page, "roles listed");

  await fold.click();
  await expect(item.getByRole("button", { expanded: true })).toBeFocused();
  await expect(item.getByRole("tree", { name: `What ${name} gives` })).toBeVisible();
  await expect(item.getByRole("treeitem", { name: /^Console, / })).toBeVisible();
  await expect(item.getByRole("treeitem").filter({ hasText: "Send console commands" })).toHaveCount(
    0,
  );
  await assertCleanLayout(page, "a role unfolded");

  await open.click();
  const sheet = page.getByRole("dialog", { name });
  // The node knows nothing of the patched-in role, so the sheet may not save it: read only.
  await expect(sheet.getByText("What this role gives everyone who holds it.")).toBeVisible();
  await sheet.getByRole("button", { name: `Actions for ${name}` }).click();
  await expect(page.getByRole("menuitem", { name: "Rename" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(sheet.getByRole("tree", { name: `Permissions for ${name}` })).toBeVisible();
  await assertCleanLayout(page, "a role open");
});

test("pending settings keep one review row and stable server controls @mobile", async ({
  page,
  node,
}) => {
  const mobile = isCompactViewport(page);
  await page.setViewportSize(mobile ? { width: 320, height: 710 } : { width: 930, height: 840 });
  const usage = page.getByRole("region", { name: "Usage" });
  const review = page.getByRole("button", { name: "Restart needed Review", exact: true });
  const actions = page.getByRole(mobile ? "region" : "group", { name: "Server actions" });
  let requests = 0;
  page.on("request", (request) => {
    if (request.url().endsWith("/actions/restart")) requests++;
  });
  const reasons = [
    "variables",
    "image",
    "ports",
    "mounts",
    "files",
    "process",
    "limits_live_failed",
    "startup_memory_flags",
  ];
  let count = 0;
  await patchJson<{ unit: { config: Record<string, unknown> } }>(page, "**/v1/units/*", (data) => {
    Object.assign(data.unit.config, {
      pendingRestart: count > 0,
      pendingRestartReasons: reasons.slice(0, count),
    });
  });
  const measure = async () => {
    await page.goto(node.paperPath);
    await expect(usage).toBeVisible();
    await waitUntilSettled(page);
    const buttons = await actions.getByRole("button").all();
    const positions = await Promise.all(buttons.map(boxOf));
    expect(positions.length).toBeGreaterThan(1);
    return { buttons, positions };
  };
  const initial = await measure();
  await expect(review).toHaveCount(0);
  if (!mobile) {
    for (const [index, button] of initial.buttons.entries()) {
      await expectCompactTarget(button);
      const previous = initial.positions[index - 1];
      if (previous)
        expect(initial.positions[index]!.x - previous.x - previous.width).toBeCloseTo(8);
    }
  }
  count = reasons.length;
  const { positions } = await measure();
  expect(positions).toEqual(initial.positions);
  await expect(review).toBeInViewport({ ratio: 1 });
  const row = await boxOf(review);
  expect(row.height).toBe(mobile ? 44 : 42);
  if (mobile) {
    const header = await boxOf(page.locator("[data-screen-header]"));
    expect(row.y).toBeCloseTo(header.y + header.height, 0);
  } else {
    const tabs = await boxOf(page.locator("main [data-section-nav]"));
    expect(row.y - tabs.y - tabs.height).toBeCloseTo(16);
    expect((await boxOf(usage)).y - row.y - row.height).toBeCloseTo(16);
  }
  await assertCleanLayout(page, "pending restart");
  await review.click();
  const dialog = page.getByRole(mobile ? "dialog" : "alertdialog");
  const list = dialog.getByRole("list", { name: "Changes on restart" });
  await expect(list.getByRole("listitem")).toHaveCount(count);
  await expect(list.getByRole("listitem").first()).toHaveText("Variables");
  await expect(list).toContainText("Resource limits");
  await expect(dialog).toContainText("retry the failed limit update");
  if (mobile) await dialog.getByRole("button", { name: "Restart", exact: true }).click();
  await expect(dialog.getByRole("button", { name: "Restart server" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  expect(requests).toBe(0);
});

test("opens Advanced across the full width of the build sheet with reduced motion @phone", async ({
  page,
  node,
}) => {
  await page.goto(`${node.projectPath}/builds`);
  await page.getByRole("button", { name: "New build", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "New build" });
  await checkTaskSurface(dialog);
  await expect(dialog).toHaveCSS("transition-duration", "0s");
  const repo = dialog.getByRole("textbox", { name: "Public repository" });
  const advanced = dialog.getByRole("button", { name: /^Advanced/u });
  await expect(advanced).toBeVisible();
  await waitUntilSettled(page);
  const a = await boxOf(advanced);
  const r = await boxOf(repo);
  expect(Math.abs(a.x + a.width - r.x - r.width)).toBeLessThanOrEqual(1);
  await page.mouse.click(r.x + r.width - 6, a.y + a.height / 2);
  await expect(advanced).toHaveAttribute("aria-expanded", "true");
  await expect(dialog.locator('[data-slot="disclosure-panel"]').first()).toHaveCSS(
    "transition-duration",
    "0s",
  );
  const close = dialog.getByRole("button", { name: "Close", exact: true });
  const box = await boxOf(close);
  await page.touchscreen.tap(box.x + box.width / 2 - 21, box.y + box.height / 2);
  await expect(dialog).toHaveCount(0);
});

test("opens a game from the whole source row, keeps edits on reselect, and keeps steps in view @phone", async ({
  page,
  node,
}) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto(`${node.projectPath}/new`);
  const main = page.getByRole("main");
  const custom = main.getByRole("button", { name: "Custom image" });
  const build = main.getByRole("button", { name: "Git repository", exact: true });
  await expect(build).toBeVisible();
  await waitUntilSettled(page);
  const a = await boxOf(custom);
  const b = await boxOf(build);
  expect(Math.abs(a.width - b.width)).toBeLessThanOrEqual(1);
  expect([a.y, a.height]).toEqual([b.y, b.height]);
  expect(b.x - a.x - a.width).toBeGreaterThanOrEqual(4);

  const game = main
    .getByRole("group", { name: "Game servers" })
    .getByRole("button", { name: /^Paper/u });
  await expect(game).toBeEnabled();
  const box = await boxOf(game);
  await game.tap({ position: { x: box.width - 8, y: box.height / 2 } });
  const basics = main.getByRole("heading", { level: 2, name: "Basics" });
  await expect(basics).toBeFocused();
  const name = main.getByLabel("Name", { exact: true });
  for (const title of ["Name", "Memory"]) {
    await expect(
      main.locator("label").filter({ hasText: new RegExp(`^${title}$`, "u") }),
    ).toHaveCSS("font-size", "14px");
  }
  await name.fill("skyblock");
  const back = main.getByRole("button", { name: "Back", exact: true });
  await back.click();
  await game.press("Space");
  await expect(basics).toBeFocused();
  await expect(name).toHaveValue("skyblock");
  await back.click();

  const steps = main.getByRole("navigation", { name: "Steps" });
  const visible = () =>
    steps.evaluate((nav) => {
      const r = nav.getBoundingClientRect();
      return [...nav.querySelectorAll("button")]
        .filter((button) => {
          const rect = button.getBoundingClientRect();
          return rect.right > r.left + 10 && rect.left < r.right - 10;
        })
        .map((button) => button.textContent);
    });
  await build.click();
  await expect.poll(visible).toEqual(["Source", "Git", "Basics"]);
  await back.click();
  await custom.click();
  await main.getByLabel("Image", { exact: true }).fill("ghcr.io/acme/app:1");
  await name.fill("demo");
  const next = main.getByRole("button", { name: "Next", exact: true });
  await next.click();
  await expect.poll(visible).toEqual(["Basics", "Resources", "Network"]);
  await next.click();
  await expect.poll(visible).toEqual(["Resources", "Network", "Review"]);
  await next.click();
  await expect(steps.locator('[aria-current="step"]')).toContainText("Review");
  await expect.poll(visible).toEqual(["Resources", "Network", "Review"]);
  await steps.getByRole("button", { name: "Resources" }).click();
  await expect.poll(visible).toEqual(["Basics", "Resources", "Network"]);
});

test("lays out narrow volume details, aligns policy and copy targets, and expands to the wide grid @phone", async ({
  page,
  node,
}) => {
  const volumeName = "mine-survival-production-data";
  const server = "minecraft-survival-production";
  const path = "/data/servers/minecraft/overworld";
  await page.setViewportSize({ width: 320, height: 840 });
  await patchJson<Schemas["VolumeList"]>(page, "**/v1/projects/*/volumes", (data) => {
    const volume = data.volumes.find((v) => v.name === "world");
    if (!volume) throw new Error("Missing world volume");
    volume.name = volumeName;
    volume.includeManagedFiles = true;
    volume.mounters = volume.mounters.map((m) => ({ ...m, unitName: server, target: path }));
  });
  await page.goto(`${node.projectPath}/volumes`);
  const row = page
    .getByRole("list", { name: "Volumes" })
    .getByRole("listitem")
    .filter({ has: page.getByRole("button", { name: `Actions for ${volumeName}`, exact: true }) });
  const details = row.getByRole("button", { name: `Details for ${volumeName}`, exact: true });
  const meter = row.getByRole("meter");
  const picker = row.getByRole("combobox", { name: `Backup policy for ${volumeName}` });
  const label = row.getByText("Backup policy", { exact: true });
  const note = row.getByText("Managed files in backups");
  const copyServer = row.getByRole("button", { name: "Copy server name" });
  const copyPath = row.getByRole("button", { name: "Copy mount path" });
  const actions = row.getByRole("button", { name: `Actions for ${volumeName}` });
  const scheduled = row.getByRole("img", { name: "Backups scheduled" });

  // Collapsed: title, reading and actions stay; policy, note and mount wait.
  await expect(details).toHaveAttribute("aria-expanded", "false");
  await expect(scheduled).toBeVisible();
  await expect(details).toHaveAccessibleDescription("Backups scheduled");
  await expect(meter).toBeVisible();
  await expect(actions).toBeVisible();
  await expect(picker).toBeHidden();
  await expect(copyPath).toBeHidden();
  await expect(note).toBeHidden();
  await waitUntilSettled(page);
  const title = await boxOf(details);
  expect(title.y + title.height).toBeLessThanOrEqual((await boxOf(meter)).y);

  // Actions menu stays independent of the disclosure.
  await actions.click();
  await expect(page.getByRole("menuitem", { name: "Copy volume name" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(actions).toBeFocused();
  await expect(details).toHaveAttribute("aria-expanded", "false");

  // Keyboard toggle preserves focus on the disclosure button.
  await details.focus();
  await page.keyboard.press("Enter");
  await expect(details).toHaveAttribute("aria-expanded", "true");
  await expect(details).toBeFocused();
  await expect(picker).toBeVisible();
  await expect(copyPath).toBeVisible();
  await expect(note).toBeVisible();
  await page.keyboard.press("Space");
  await expect(details).toHaveAttribute("aria-expanded", "false");
  await expect(details).toBeFocused();

  // Tapping the reading opens the disclosure; clicking the bottom edge closes it.
  const disk = await boxOf(meter);
  await page.touchscreen.tap(disk.x + 4, disk.y + disk.height / 2);
  await expect(details).toHaveAttribute("aria-expanded", "true");
  await waitUntilSettled(page);
  const expanded = await boxOf(row);
  await page.mouse.click(expanded.x + 3, expanded.y + expanded.height - 4);
  await expect(details).toHaveAttribute("aria-expanded", "false");
  await waitUntilSettled(page);

  // The name itself opens the details; copy targets span the meter and stay clear of the policy.
  await details.getByText(volumeName, { exact: true }).click();
  await expect(details).toHaveAttribute("aria-expanded", "true");
  await expect(picker).toBeEnabled();
  await expect(copyServer.getByText("Mounted on", { exact: true })).toBeVisible();
  await expect(copyPath.getByText("Mount path", { exact: true })).toBeVisible();
  await waitUntilSettled(page);
  expect(await row.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);

  const nameBox = await boxOf(details);
  const meterBox = await boxOf(meter);
  const serverBox = await boxOf(copyServer);
  const pathBox = await boxOf(copyPath);
  const field = await boxOf(picker);
  const caption = await boxOf(label);
  expect(nameBox.y + nameBox.height).toBeLessThanOrEqual(meterBox.y);
  expect(serverBox.y).toBeGreaterThanOrEqual(meterBox.y + meterBox.height);
  expect(serverBox.y + serverBox.height).toBeLessThanOrEqual(pathBox.y);
  expect(pathBox.y + pathBox.height).toBeLessThanOrEqual(field.y);
  expect(field.y - meterBox.y - meterBox.height).toBeGreaterThanOrEqual(12);
  for (const box of [serverBox, pathBox]) {
    expect(box.width).toBeGreaterThanOrEqual(meterBox.width);
    expect(box.height).toBeGreaterThanOrEqual(44);
  }
  expect.soft(caption.y + caption.height / 2).toBeCloseTo(field.y + field.height / 2, 0);
  expect.soft((await boxOf(note)).x).toBeCloseTo(field.x, 0);
  await expect.soft(picker).toHaveCSS("font-size", "14px");

  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  const clipboard = () => page.evaluate(() => navigator.clipboard.readText());
  await copyServer.click({ position: { x: serverBox.width - 3, y: serverBox.height / 2 } });
  await expect.poll(clipboard).toBe(server);
  const x = field.x + field.width / 2;
  await page.touchscreen.tap(x, pathBox.y + pathBox.height - 1);
  await expect(copyPath).toHaveAttribute("data-copied", "");
  await expect.poll(clipboard).toBe(path);
  await expect(page.getByRole("dialog", { name: /^Mounts for/u })).toHaveCount(0);
  await expect(page.getByRole("tooltip")).toHaveCount(0);
  await expect(details).toHaveAttribute("aria-expanded", "true");

  await page.touchscreen.tap(x, field.y + field.height / 2 - 21);
  await expect(page.getByRole("listbox")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(picker).toBeFocused();

  // The wide grid shows every column without a disclosure.
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(details).toBeHidden();
  await expect(scheduled).toBeHidden();
  await expect(picker).toBeVisible();
  await expect(row.getByRole("link", { name: server })).toBeVisible();
  await expect(copyPath).toBeVisible();
  await expect(row.getByRole("button", { name: "Copy volume name" })).toBeVisible();
});

test("keeps what was typed when the organisation is confirmed late @phone", async ({
  page,
  node,
}) => {
  const confirm = await holdRoute(page, "**/v1/orgs");
  // A page in the organisation remembers it, so "/" opens it before the list has answered.
  await page.goto(node.orgPath);
  await waitUntilSettled(page);
  await expect(page.getByRole("heading", { name: node.orgName, level: 1 })).toBeVisible();
  await page.goto("/");
  const filter = page.getByRole("textbox", { name: "Filter projects and servers" });
  await filter.fill("pap");
  const answered = page.waitForResponse("**/v1/orgs");
  confirm();
  await answered;
  await waitUntilSettled(page);
  await expect(filter).toHaveValue("pap");
  await expect(filter).toBeFocused();
});

test("aligns budget controls, centres ticks, preserves Unlimited precision, and resists scroll drags @phone", async ({
  page,
  node,
}) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto(`${node.orgPath}/budget`);
  await page.getByRole("button", { name: "Edit budget", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Edit budget" });
  await expect(dialog).toBeVisible();
  await waitUntilSettled(page);

  for (const name of ["CPU", "Memory", "Disk"]) {
    const row = dialog.getByRole("group", { name, exact: true });
    const bounds = await boxOf(row);
    const rail = await boxOf(row.locator('[data-slot="resource-rail"]'));
    const amount = await boxOf(row.getByRole("spinbutton"));
    const choice = await boxOf(row.locator("label").filter({ hasText: "Unlimited" }));
    expect(Math.abs(rail.y + rail.height / 2 - amount.y - amount.height / 2)).toBeLessThan(1);
    expect(choice.y).toBeGreaterThanOrEqual(amount.y + amount.height);
    expect(Math.abs(choice.x + choice.width / 2 - bounds.x - bounds.width / 2)).toBeLessThan(1);
  }

  await page.setViewportSize({ width: 320, height: 640 });
  await waitUntilSettled(page);
  const tickIssues = await dialog.evaluate((el) => {
    const ticks = [...el.querySelectorAll('[data-slot="resource-tick"]')];
    const stops = [...el.querySelectorAll('[data-slot="resource-stops"] button')];
    if (stops.length === 0 || stops.length !== ticks.length) {
      return [`mismatch ${ticks.length} vs ${stops.length}`];
    }
    return stops.flatMap((stop, index) => {
      const label = stop.getBoundingClientRect();
      if (label.width === 0 || label.height === 0) return [];
      const tick = ticks[index]!.getBoundingClientRect();
      const diff = Math.abs(label.x + label.width / 2 - (tick.x + tick.width / 2));
      return diff >= 0.5 ? [`${stop.textContent?.trim()}: ${diff}`] : [];
    });
  });
  expect(tickIssues).toEqual([]);

  const cpu = dialog.getByRole("spinbutton", { name: "CPU" });
  const slider = dialog.getByRole("slider", { name: "CPU" });
  const toggle = dialog.getByRole("checkbox", { name: "Unlimited" }).first();
  await toggle.uncheck();
  await cpu.fill("3.25");
  await cpu.blur();
  await waitUntilSettled(page);
  const position = await boxOf(cpu);
  const thumb = dialog.locator('[data-slot="resource-thumb"]').first();
  const x = (await boxOf(thumb)).x;
  await toggle.check();
  await expect(cpu).toBeVisible();
  await expect(cpu).toBeDisabled();
  await expect(cpu).toHaveValue("3.25");
  await expect(slider).toHaveAttribute("aria-valuetext", "Unlimited");
  await waitUntilSettled(page);
  expect((await boxOf(cpu)).x).toBeCloseTo(position.x);
  expect((await boxOf(thumb)).x).toBeCloseTo(x);
  await toggle.uncheck();
  await expect(cpu).toBeEnabled();
  await expect(cpu).toHaveValue("3.25");
  await expect(slider).toHaveAttribute("aria-valuetext", "3.25 cores");

  await page.setViewportSize({ width: 320, height: 480 });
  await waitUntilSettled(page);
  const viewport = dialog.locator("[data-slot=scroll-area-viewport]").first();
  const session = await page.context().newCDPSession(page);
  const touch = touchOn(session);
  try {
    for (const value of ["3", "Unlimited"]) {
      if (value === "Unlimited") await toggle.check();
      else await cpu.fill(value);
      await viewport.evaluate((el) => {
        el.scrollTop = 0;
      });
      // Finish the reset before listening for the swipe's scrollend.
      await waitUntilSettled(page);
      const scrolled = await viewport.evaluateHandle((el) => ({
        done: new Promise<void>((resolve) =>
          el.addEventListener("scrollend", () => resolve(), { once: true }),
        ),
      }));
      const box = await boxOf(slider);
      const sx = box.x + box.width * 0.25;
      const sy = box.y + box.height / 2;
      await touch("touchStart", sx, sy);
      // A scrolling thumb can drift sideways before the browser takes over.
      if (value === "Unlimited") await touch("touchMove", sx + 12, sy - 1);
      else await touch("touchMove", sx + 10, sy - 8);
      for (const up of [25, 40, 55, 70]) await touch("touchMove", sx + 12, sy - up);
      await touch("touchEnd");
      await scrolled.evaluate(({ done }) => done);
      await expect.poll(() => viewport.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
      if (value === "Unlimited") await expect(toggle).toBeChecked();
      else await expect(cpu).toHaveValue(value);
    }
    // A fling can leave the rail behind the sticky header.
    await slider.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
    const rail = await boxOf(slider);
    await page.touchscreen.tap(rail.x + 8, rail.y + rail.height / 2);
    await expect(toggle).toBeChecked();
    const y = rail.y + rail.height / 2;
    await touch("touchStart", rail.x + rail.width / 2, y);
    for (const left of [0.4, 0.3, 0.2, 0.1, 0]) {
      await touch("touchMove", rail.x + 8 + (rail.width - 16) * left, y + 3);
    }
    await expect(toggle).toBeChecked();
    await touch("touchEnd");
    await expect(toggle).not.toBeChecked();
    await expect(cpu).toHaveValue("0.25");
  } finally {
    await session.detach();
  }
});

test("phone forms meet the keyboard, reveal the focused field and dismiss by swiping the header @phone", async ({
  page,
  node,
}) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto(node.orgPath);
  const open = page.getByRole("main").getByRole("button", { name: "New project", exact: true });
  await open.tap();
  const dialog = page.getByRole("dialog", { name: "New project" });
  const input = dialog.getByRole("textbox");
  await expect(input).toBeFocused();
  await input.fill("pvp-friends");
  await setSimulatedKeyboardHeight(page, 380);
  await checkTaskSurface(dialog);
  const box = await boxOf(dialog);
  expect([box.x, box.width, box.y + box.height]).toEqual([0, 320, 380]);
  const action = await boxOf(dialog.getByRole("button", { name: "Create project" }));
  expect(action.height).toBeGreaterThanOrEqual(44);
  expect(action.y + action.height).toBeLessThanOrEqual(380);
  await setSimulatedKeyboardHeight(page, null);
  const session = await page.context().newCDPSession(page);
  const touch = touchOn(session);
  try {
    const top = (await boxOf(dialog)).y;
    await touch("touchStart", 160, top + 10);
    for (const dy of [28, 56, 84, 112, 140, 168, 196]) await touch("touchMove", 160, top + dy);
    await touch("touchEnd");
    await expect(dialog).toBeHidden();
  } finally {
    await session.detach();
  }
  // The filter only appears in larger organisations.
  await patchJson<{ units: Schemas["Unit"][] }>(page, "**/v1/projects/*/units", (data) => {
    const first = data.units[0];
    if (first) {
      data.units.push(
        ...Array.from({ length: 7 }, (_, i) => ({
          ...first,
          id: `${first.id}-${i}`,
          name: `instance-${i}`,
        })),
      );
    }
  });
  await page.goto(`${node.orgPath}/members`);
  await page.getByRole("main").getByRole("button", { name: "Invite", exact: true }).click();
  const invite = page.getByRole("dialog", { name: "Create invite link" });
  await invite.getByText("Projects & servers", { exact: true }).click();
  const filter = invite.getByRole("textbox", { name: "Filter projects or servers" });
  await expect(filter).toBeVisible();
  await filter.focus();
  await setSimulatedKeyboardHeight(page, 320);
  await checkTaskSurface(invite);
  const submit = invite.getByRole("button", { name: "Create invite link", exact: true });
  await expect
    .poll(async () => {
      const r = await boxOf(filter);
      return (
        r.y + r.height <= (await boxOf(submit)).y &&
        r.y > (await boxOf(invite.getByRole("heading"))).y
      );
    })
    .toBe(true);
  await page.keyboard.press("Escape");
  await expect(invite).toBeHidden();
});

// A phone on its side keeps the phone's shell; a tablet-sized window crosses to the desktop's. The
// shell holds while a field has focus, so each crossing happens with the field let go.
test("keeps Jump and Search usable through a resize across shells @phone", async ({
  page,
  node,
}) => {
  await page.goto(node.orgPath);
  const jump = page.getByRole("button", { name: "Jump to server" });
  const desktop = page.locator("header").getByRole("button", { name: /Search/u });
  await jump.click();
  const local = page.getByRole("dialog", { name: "Jump to server" });
  await checkTaskSurface(local);
  const before = await boxOf(local.getByRole("textbox"));
  await page.getByRole("button", { name: "Search all organisations" }).click();
  const search = page.getByRole("dialog", { name: "Search", exact: true });
  const input = search.getByPlaceholder("Search all organisations…");
  await expect(search).toHaveAccessibleDescription("Search servers, projects, recipes, and pages");
  await checkTaskSurface(search);
  expect(await boxOf(input)).toEqual(before);
  await input.fill("paper");
  await input.blur();
  await page.setViewportSize({ width: 1024, height: 768 });
  await expect(page.locator("html")).toHaveAttribute("data-shell", "desktop");
  await expect(search).toHaveAttribute("data-slot", "sheet-content");
  await expect(input).toHaveValue("paper");
  await input.focus();
  await expect(input).toHaveCSS("font-size", "16px");
  await expect(search.locator('[data-slot="input-group"]')).toHaveCSS("height", "44px");
  const list = await boxOf(search.locator('[data-slot="command-list"]'));
  expect(list.y + list.height).toBeCloseTo(768, 0);
  await page.keyboard.press("Escape");
  await expect(desktop).toBeFocused();

  await desktop.click();
  await expect(search).toHaveAttribute("data-slot", "dialog-content");
  await expect(input).toBeFocused();
  await input.blur();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator("html")).toHaveAttribute("data-shell", "phone");
  await input.focus();
  await setSimulatedKeyboardHeight(page, 420);
  await expect
    .poll(async () => {
      const box = await boxOf(search);
      return box.y + box.height;
    })
    .toBeLessThanOrEqual(420);
  await expect(input).toBeFocused();
  await page.keyboard.press("Escape");
  await setSimulatedKeyboardHeight(page, null);
  await expect(jump).toBeFocused();

  await jump.click();
  await checkTaskSurface(local);
  const field = local.getByRole("textbox");
  await expect(field).toBeFocused();
  await field.fill("paper");
  await field.blur();
  await page.setViewportSize({ width: 1024, height: 768 });
  await expect(page.locator("html")).toHaveAttribute("data-shell", "desktop");
  await field.focus();
  await expect(field).toHaveValue("paper");
  await field.press("Escape");
  await expect(field).toHaveValue("");
  await expect(field).toBeFocused();
  await field.press("Escape");
  await expect(local).toBeHidden();
  await expect(desktop).toBeFocused();
});

test.describe("in motion", () => {
  test.use({ reducedMotion: "no-preference" });

  test("keeps sidebar icons on the rail and New project above the list mid-slide", async ({
    page,
  }) => {
    await page.goto("/");
    const sidebar = page.locator('[data-slot="sidebar"]');
    await expect(sidebar.getByRole("button", { name: "New project", exact: true })).toBeVisible();
    await expect(sidebar.locator("[data-sidebar-project]").first()).toBeVisible();
    const frames = await sidebar.evaluate(async (el) => {
      const bounds = (selector: string) => el.querySelector(selector)!.getBoundingClientRect();
      const centre = (selector: string) => {
        const rect = bounds(selector);
        return rect.left + rect.width / 2;
      };
      const rail = centre('[data-slot="alloco-logo"] [data-part="mark"]');
      const frames = [];
      for (const phase of ["closing", "opening"]) {
        document.querySelector<HTMLElement>('[data-slot="sidebar-trigger"]')!.click();
        await new Promise(requestAnimationFrame);
        const animations = el
          .getAnimations({ subtree: true })
          .filter((a) => a instanceof CSSTransition);
        // Seek the real transitions together, independent of the test runner's frame rate.
        for (const a of animations) {
          a.pause();
          a.currentTime = 60;
        }
        frames.push({
          phase,
          width: bounds('[data-slot="sidebar-container"]').width,
          project: centre("[data-sidebar-project] a > svg") - rail,
          organisation:
            centre('[data-sidebar="header"] [data-sidebar="menu-button"] > span') - rail,
          account: centre('[data-sidebar="footer"] [data-slot="avatar"]') - rail,
          overlap:
            bounds('[data-sidebar="group-action"]').bottom > bounds("[data-sidebar-project]").top,
        });
        for (const a of animations) a.finish();
      }
      return frames;
    });
    for (const frame of frames) {
      expect(frame.width, frame.phase).toBeGreaterThan(64);
      expect(frame.width, frame.phase).toBeLessThan(256);
      expect(frame.project, frame.phase).toBeCloseTo(0);
      expect(frame.organisation, frame.phase).toBeCloseTo(0);
      expect(frame.account, frame.phase).toBeCloseTo(0);
      expect(frame.overlap, frame.phase).toBe(false);
    }
  });

  test("animates Advanced in both directions", async ({ page, node }) => {
    await page.goto(`${node.projectPath}/builds`);
    await page.getByRole("button", { name: "New build", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "New build" });
    const trigger = dialog.getByRole("button", { name: /^Advanced/u });
    // Observe real intermediate heights. Measuring just a duration would miss an
    // unmounted closing panel or a jump from zero straight to the final size.
    await dialog.evaluate((el) => {
      el.addEventListener("transitionrun", (event) => {
        if (!(event instanceof TransitionEvent) || event.propertyName !== "height") return;
        const panel = event.target;
        if (!(panel instanceof HTMLElement) || panel.dataset["slot"] !== "disclosure-panel") return;
        const transition = panel
          .getAnimations()
          .find((a) => a instanceof CSSTransition && a.transitionProperty === "height");
        if (!transition?.effect) return;
        transition.currentTime = Number(transition.effect.getTiming().duration) / 2;
        const h = panel.getBoundingClientRect().height;
        if (h > 0 && h < panel.scrollHeight)
          el.setAttribute(
            panel.hasAttribute("data-ending-style") ? "data-collapsing" : "data-expanding",
            "true",
          );
      });
    });
    await trigger.click();
    await expect(dialog).toHaveAttribute("data-expanding", "true");
    const panel = dialog.locator('[data-slot="disclosure-panel"]');
    await panel.evaluate((el) =>
      Promise.all(el.getAnimations().map((a) => a.finished)).then(() => undefined),
    );
    await trigger.click();
    await expect(dialog).toHaveAttribute("data-collapsing", "true");
    await expect(panel).toHaveCount(0);
  });

  test("keeps a chart's reading where a finger left it @phone", async ({ page, node }) => {
    await page.goto(node.paperPath);
    const chart = page.getByRole("img", { name: /^CPU usage/u });
    const tip = page.locator("[data-slot=chart-tip]");
    const stamp = tip.locator("div").first();
    const session = await page.context().newCDPSession(page);
    const touch = touchOn(session);
    try {
      // Live 1m range exercises both scrub-release clamping and the moving clock marker.
      await page.getByRole("combobox", { name: "Time range" }).click();
      await page.getByRole("option", { name: "1m", exact: true }).click();
      await expect(chart).toBeVisible({ timeout: 15_000 });
      const box = await boxOf(chart);
      const y = box.y + box.height / 2;
      const clears = async (finger: number) => {
        const shown = await boxOf(tip);
        expect(shown.y + shown.height, "the reading clears the finger").toBeLessThan(finger);
        expect(shown.x).toBeGreaterThanOrEqual(0);
        expect(shown.x + shown.width).toBeLessThanOrEqual(page.viewportSize()!.width);
      };
      await touch("touchStart", box.x + box.width - 60, y);
      await touch("touchMove", box.x + box.width - 30, y);
      await clears(box.y);
      await touch("touchMove", box.x + box.width - 4, y - 50);
      await expect.poll(async () => (await boxOf(tip)).y).toBeLessThan(y - 100);
      await clears(y - 50);
      await touch("touchEnd");
      await expect(tip).toHaveCount(1);
      await clears(box.y);

      // The picked sample moves left with the line rather than sliding along it.
      const marker = chart.locator(":scope > div").last();
      const left = () => marker.evaluate((el: HTMLElement) => Number.parseFloat(el.style.left));
      const from = await left();
      await expect.poll(left).toBeLessThan(from);

      const scroller = page.locator("main [data-slot=scroll-area-viewport]").first();
      // A finger that strays upwards still reads the chart it is on, and the old pick stays gone.
      const next = await boxOf(page.getByRole("img", { name: /^Memory usage/u }));
      const before = await tip.textContent();
      await touch("touchStart", next.x + 40, next.y + 22);
      for (const by of [8, 18, 30, 45, 60]) {
        await touch("touchMove", next.x + 40 + by, next.y + 22 - by * 1.2);
      }
      await touch("touchEnd");
      await expect(tip).toHaveCount(1);
      await expect(tip).toContainText("Memory");
      await expect(tip).not.toHaveText(before ?? "");
      expect(await scroller.evaluate((el) => el.scrollTop)).toBe(0);

      // A scroll that starts on another chart is not a press on it.
      const other = await boxOf(page.getByRole("img", { name: /^Network I\/O/u }));
      const at = await stamp.textContent();
      await touch("touchStart", other.x + 60, other.y + 20);
      for (const up of [10, 25, 40, 55]) {
        await touch("touchMove", other.x + 60, other.y + 20 - up);
      }
      await touch("touchEnd");
      await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
      await expect(stamp).toHaveText(at ?? "");

      await page.getByRole("main").getByRole("heading", { level: 1 }).tap();
      await expect(tip).toHaveCount(0);
    } finally {
      await session.detach();
    }
  });
});

test("reaches every permitted section by its chip at 320px, in place @phone", async ({
  page,
  node,
}) => {
  await page.setViewportSize({ width: 320, height: 710 });
  for (const [path, name] of [
    [node.paperPath, "Server sections"],
    [node.projectPath, "Project sections"],
    [`${node.orgPath}/members`, "Organisation sections"],
    ["/node", "Node sections"],
  ] as const) {
    await page.goto(path);
    const nav = page.getByRole("navigation", { name, exact: true });
    const chips = nav.getByRole("link");
    await expect(chips.first()).toBeVisible();
    await waitUntilSettled(page);
    const depth = await page.evaluate(() => history.length);
    const top = (await boxOf(nav)).y;
    for (const chip of await chips.all()) {
      await chip.click();
      await expect(chip).toHaveAttribute("aria-current", "page");
      // The strip brings the section chosen into view, and nothing above the content moves.
      await expect(chip).toBeInViewport({ ratio: 1 });
      expect((await boxOf(nav)).y).toBe(top);
    }
    expect(await page.evaluate(() => history.length)).toBe(depth);
  }
});

test("node settings keep the section and current resource in view @phone", async ({ page }) => {
  await page.goto("/node/system");
  const main = page.getByRole("main");
  const viewport = main.locator('[data-slot="scroll-area-viewport"]').first();
  const builds = main.getByRole("heading", { name: "Builds" });
  const memory = main.getByText("Memory", { exact: true });
  const disk = main.getByText("Disk", { exact: true });
  await expect(memory).toBeVisible();
  await waitUntilSettled(page);
  // The sections stick below the screen's own header.
  const header = await boxOf(main.locator("[data-screen-header]"));
  const top = header.y + header.height;
  await viewport.evaluate(
    (el, y) => {
      el.scrollTop = y;
    },
    (await boxOf(memory)).y - top - 60,
  );
  const heading = await boxOf(builds);
  const field = await boxOf(memory);
  expect(heading.y).toBeGreaterThanOrEqual(top);
  expect(field.y).toBeGreaterThan(heading.y + heading.height);
  await viewport.evaluate((el) => {
    el.scrollTop += 32;
  });
  expect(await boxOf(builds)).toEqual(heading);
  expect(await boxOf(memory)).toEqual(field);
  await viewport.evaluate((el) => {
    el.scrollTop += 140;
  });
  expect((await boxOf(memory)).y).toBeLessThan(top);
  expect((await boxOf(disk)).y).toBeCloseTo(field.y, 0);
});

test("the sidebar follows horizontal swipes and lets its list scroll vertically @phone", async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 600 });
  await page.goto("/");
  const trigger = page.locator('[data-slot="sidebar-trigger"]').first();
  await expect(trigger).toBeVisible();
  const sidebar = page.getByRole("dialog", { name: "Sidebar" });
  const session = await page.context().newCDPSession(page);
  const touch = touchOn(session);
  try {
    await trigger.tap();
    await expect(sidebar).toBeVisible();
    const list = sidebar.locator('[data-sidebar="content"]');
    const scrolled = await list.evaluateHandle((el) => ({
      done: new Promise<void>((resolve) =>
        el.addEventListener("scrollend", () => resolve(), { once: true }),
      ),
    }));
    await touch("touchStart", 140, 400);
    for (const y of [370, 340, 310, 280, 250]) await touch("touchMove", 140, y);
    await touch("touchEnd");
    await scrolled.evaluate(({ done }) => done);
    await expect.poll(() => list.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    await touch("touchStart", 240, 300);
    for (const x of [220, 200, 180, 160]) await touch("touchMove", x, 300);
    await expect.poll(async () => (await boxOf(sidebar)).x).toBeLessThan(-20);
    for (const x of [120, 80, 40, 10]) await touch("touchMove", x, 300);
    await touch("touchEnd");
    await expect(sidebar).toBeHidden();
    const menu = await boxOf(trigger);
    const y = menu.y + menu.height / 2;
    await touch("touchStart", menu.x + menu.width / 2, y);
    for (const x of [70, 100, 140]) await touch("touchMove", x, y);
    const opening = await boxOf(sidebar);
    expect(opening.x).toBeLessThan(0);
    expect(opening.x + opening.width).toBeGreaterThan(50);
    for (const x of [180, 220, 260]) await touch("touchMove", x, y);
    await touch("touchEnd");
    await expect(sidebar).toBeVisible();
    const close = sidebar.getByRole("button", { name: "Close sidebar" });
    const button = await boxOf(close);
    expect(button.x + button.width).toBeLessThanOrEqual((await boxOf(sidebar)).width);
    // An icon button paints 36 px; touch.spec checks its 44 px hit area.
    expect(Math.min(button.width, button.height)).toBeGreaterThanOrEqual(36);
    await close.tap();
    await expect(sidebar).toBeHidden();
    await trigger.tap();
    await page.touchscreen.tap(350, 300);
    await expect(sidebar).toBeHidden();
  } finally {
    await session.detach();
  }
});

test("the panel offers a standalone install from a deep link @phone", async ({ page }) => {
  await page.goto("/node/system");
  const session = await page.context().newCDPSession(page);
  try {
    const { errors, data } = await session.send("Page.getAppManifest");
    expect(errors).toEqual([]);
    expect(JSON.parse(data ?? "{}")).toMatchObject({
      display: "standalone",
      start_url: "/",
      scope: "/",
    });
    expect((await session.send("Page.getInstallabilityErrors")).installabilityErrors).toEqual([]);
  } finally {
    await session.detach();
  }
});

test("mouse drags and keyboard steps share the node slider", async ({ page }) => {
  await page.goto("/node/system");
  const slider = page.getByRole("slider", { name: "Memory", exact: true });
  await slider.scrollIntoViewIfNeeded();
  const rail = await boxOf(slider);
  const y = rail.y + rail.height / 2;
  await page.mouse.move(rail.x + 10, y);
  await page.mouse.down();
  await expect(slider).toHaveAttribute("aria-valuetext", "1 GiB");
  await page.mouse.move(rail.x + rail.width + 10, y, { steps: 6 });
  await page.mouse.up();
  await expect(slider).toHaveAttribute("aria-valuetext", "128 GiB");
  await expect(slider).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(slider).toHaveAttribute("aria-valuetext", "64 GiB");
});

test("clipped values unfold inline and return to direct copy when they fit", async ({
  page,
  node,
}) => {
  const vars = `/v1/units/${node.paper}/variables`;
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  const key = "PANEL_WRAP_EXAMPLE";
  const value = "-Xms1g -Xmx2g -XX:+UseG1GC -XX:MaxGCPauseMillis=200 -XX:+ParallelRefProcEnabled";
  await page.route(`**${vars}`, (route) =>
    route.fulfill({
      json: { variables: [{ id: "example", key, kind: "value", revision: 1, value }] },
    }),
  );
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${node.paperPath}/variables`);
  const toggle = page.getByRole("button", { name: `Expand ${key} value` });
  const copy = page.getByRole("button", { name: `Copy ${key} value` });
  await expect(toggle).toBeVisible();
  await waitUntilSettled(page);
  const closed = await boxOf(toggle);
  const chevron = await boxOf(toggle.locator("svg"));
  const glyph = await boxOf(copy.locator("svg"));
  const menu = await boxOf(page.getByRole("button", { name: `Actions for ${key}` }).locator("svg"));
  expect(glyph.x + glyph.width / 2).toBeCloseTo(menu.x + menu.width / 2, 0);
  expect(glyph.y).toBeGreaterThan(menu.y);
  expect(chevron.y + chevron.height / 2).toBeCloseTo(glyph.y + glyph.height / 2, 0);
  expect(glyph.y + glyph.height / 2).toBeCloseTo(closed.y + closed.height / 2, 0);
  await toggle.press("Enter");
  const collapse = page.getByRole("button", { name: `Collapse ${key} value` });
  await expect(collapse).toBeFocused();
  await waitUntilSettled(page);
  expect((await boxOf(collapse)).height).toBeGreaterThan(closed.height);
  for (const width of [390, 1080]) {
    await page.setViewportSize({ width, height: 844 });
    await waitUntilSettled(page);
    const text = await boxOf(collapse.locator(".value-disclosure"));
    const cell = await boxOf(collapse.locator("xpath=ancestor::td"));
    const top = text.y - cell.y;
    const bottom = cell.y + cell.height - text.y - text.height;
    expect(top).toBeGreaterThanOrEqual(11);
    expect(Math.abs(top - bottom)).toBeLessThanOrEqual(1);
    for (const icon of [collapse.locator("svg"), copy.locator("svg")]) {
      const box = await boxOf(icon);
      expect(box.y + box.height / 2).toBeCloseTo(text.y + text.height / 2, 0);
    }
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await waitUntilSettled(page);
  await copy.click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(value);
  await expect(collapse).toBeVisible();
  await collapse.click();
  await waitUntilSettled(page);
  expect((await boxOf(toggle)).height).toBe(closed.height);
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { value: undefined }));
  await copy.click();
  await expect(collapse).toBeVisible();
  await expect.poll(() => page.evaluate(() => getSelection()?.toString())).toBe(value);
  await page.setViewportSize({ width: 1800, height: 900 });
  await expect(copy).toHaveText(value);
  await expect(toggle).toHaveCount(0);
});

test("copying a clipped redirect leaves domain details closed", async ({ page, node }) => {
  const hostname = "redirect.example.org";
  const to = "https://example.org/" + "long-path/".repeat(12);
  await page.route(`**/v1/units/${node.paper}/domains`, (route) =>
    route.fulfill({
      json: {
        domains: [
          {
            id: "dom_redirect",
            dnsWarning: null,
            lastCheck: null,
            unitId: node.paper,
            kind: "http",
            hostname,
            routes: [],
            acmeState: "active",
            dns: { state: "synced", detail: null },
            verification: { verifiedAt: "2026-01-01T00:00:00Z" },
            certificate: { state: "pending" },
            redirect: { status: 301, to, preservePath: true },
          },
        ],
      },
    }),
  );
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto(`${node.paperPath}/network`);
  await page.getByRole("button", { name: "Expand redirect URL" }).click();
  await page.getByRole("button", { name: "Copy redirect URL" }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(to);
  await expect(page.getByRole("button", { name: `Details for ${hostname}` })).toHaveAttribute(
    "aria-expanded",
    "false",
  );
});
