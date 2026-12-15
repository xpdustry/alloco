/**
 * Deterministic visual regression checks against the fake node at desktop and portrait widths.
 * Covers overflow, alignment, surface consistency, layout stability, accessible reduced motion,
 * and small stable vector visual round-trips without brittle full-page OS font snapshots.
 */
import { expect, type CDPSession, type Page } from "@playwright/test";

import type { Schemas } from "../src/api/client.ts";
import { panelHref } from "../src/navigation/links.ts";
import { NODE_TABS, ORG_TABS, PROJECT_TABS, SERVER_TABS } from "../src/navigation/router.ts";
import { checkCompactControls, expectCompactTarget } from "./compact.ts";
import {
  assertCleanLayout,
  assertSurfaceConsistency,
  boxOf,
  checkSection,
  isCompactViewport,
  checkTaskSurface,
  seededPlaces,
  setSimulatedKeyboardHeight,
  test,
  waitUntilSettled,
} from "./visualHelpers.ts";

test(
  "keeps core screens overflow-free, aligned, and surface-consistent",
  { tag: "@mobile" },
  async ({ page }) => {
    const places = await seededPlaces(page);
    const routes: ReadonlyArray<readonly [string, string]> = [
      ["home", places.orgPath],
      ["project", places.projectPath],
      ["server-overview", places.serverPath],
      ["server-files", `${places.serverPath}/files`],
      ["server-backups", `${places.serverPath}/backups`],
      ["server-settings", `${places.serverPath}/settings`],
      ["server-network", `${places.serverPath}/network`],
      ["server-access", `${places.serverPath}/access`],
      ["org-members", `${places.orgPath}/members`],
      ["org-roles", `${places.orgPath}/roles`],
      ["org-budget", `${places.orgPath}/budget`],
      ["org-settings", `${places.orgPath}/settings`],
      ["activity", `${places.orgPath}/history`],
      ["recipes", "/recipes"],
      ["account", "/account"],
      ["node-health", "/node"],
      ["node-system", "/node/system"],
      ["node-people", "/node/people"],
      ["node-logs", "/node/logs"],
      ["not-found", "/missing-visual-route"],
    ];

    for (const [name, path] of routes) {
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
      ["narrow-home", places.orgPath],
      ["narrow-server-settings", `${places.serverPath}/settings`],
      ["narrow-org-members", `${places.orgPath}/members`],
      ["narrow-node-system", "/node/system"],
      ["narrow-account", "/account"],
    ] as const) {
      await page.goto(path);
      await waitUntilSettled(page);
      await assertCleanLayout(page, `${name}-${narrow.width}`);
      await assertSurfaceConsistency(page, `${name}-${narrow.width}`);
    }
  },
);

test("keeps local filters steady and the clear target separate from typing @mobile", async ({
  page,
}) => {
  const places = await seededPlaces(page);
  for (const path of [
    places.orgPath,
    places.projectPath,
    `${places.orgPath}/history`,
    "/node/logs",
    `${places.projectPath}/new`,
  ]) {
    // At 820 px the source field wraps directly above Custom image on a touch laptop.
    if (path.endsWith("/new")) await page.setViewportSize({ width: 820, height: 900 });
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
      const touch = matchMedia("(width < 48rem), (any-pointer: coarse)").matches;
      const rect = button.getBoundingClientRect();
      const x = rect.x + rect.width / 2;
      const y = rect.y + rect.height / 2;
      const input = button.closest("[data-quick-filter]")?.querySelector("input");
      const radius = touch ? 21 : 13;
      const field = input?.getBoundingClientRect();
      return {
        clear: [-radius, radius].every(
          (d) =>
            button.contains(document.elementFromPoint(x + d, y)) &&
            button.contains(document.elementFromPoint(x, y + d)),
        ),
        text:
          field &&
          document.elementFromPoint(field.right - 1, y) === input &&
          [-radius, radius].every(
            (d) => document.elementFromPoint(field.left + field.width / 2, y + d) === input,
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
  }
});

test("opens a game from the whole source row and keeps edits on reselect @mobile", async ({
  page,
  isMobile,
}) => {
  const { projectPath } = await seededPlaces(page);
  if (isMobile) await page.setViewportSize({ width: 320, height: 710 });
  await page.goto(`${projectPath}/new`);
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
  const edge = { x: box.width - 8, y: box.height / 2 };
  if (isMobile) await game.tap({ position: edge });
  else await game.click({ position: edge });
  const basics = main.getByRole("heading", { level: 2, name: "Basics" });
  await expect(basics).toBeFocused();
  const name = main.getByLabel("Name", { exact: true });
  if (isMobile) {
    for (const title of ["Name", "Memory"]) {
      await expect(
        main.locator("label").filter({ hasText: new RegExp("^" + title + "$", "u") }),
      ).toHaveCSS("font-size", "14px");
    }
  }
  await name.fill("skyblock");
  await main.getByRole("button", { name: "Back", exact: true }).click();
  await game.press("Space");
  await expect(basics).toBeFocused();
  await expect(name).toHaveValue("skyblock");
});

test("aligns role holders across different actions and keeps those actions independent @mobile", async ({
  page,
  isMobile,
}) => {
  const { orgPath } = await seededPlaces(page);
  await page.route("**/v1/orgs/*/roles", async (route) => {
    const response = await route.fetch();
    const json = (await response.json()) as { roles: Schemas["Role"][] };
    const viewer = json.roles.find((role) => role.name === "Viewer");
    if (!viewer) throw new Error("Missing Viewer");
    json.roles.push({
      ...viewer,
      id: "rol_00000000000000000000000029",
      name: "QA",
      builtIn: false,
      holders: 0,
    });
    await route.fulfill({ response, json });
  });
  await page.setViewportSize(isMobile ? { width: 320, height: 710 } : { width: 1160, height: 840 });
  await page.goto(orgPath + "/roles");
  const toggle = page.getByRole("button", { name: "Permissions for QA" });
  await expect(toggle).toBeVisible();
  await waitUntilSettled(page);
  const holders = page.locator("[data-role-holders]:visible");
  if (isMobile) await expect(holders).toHaveCount(0);
  else {
    const columns = await holders.evaluateAll((items) =>
      items.map((el) => el.getBoundingClientRect().left),
    );
    expect(columns.length).toBeGreaterThan(1);
    expect(Math.max(...columns) - Math.min(...columns)).toBeLessThan(1);
  }
  const menu = page.getByRole("button", { name: "Actions for QA" });
  await menu.click();
  await expect(page.getByRole("menuitem", { name: "Rename" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await toggle.press("Enter");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(
    page.getByText("Changes apply immediately to everyone with this role."),
  ).toBeVisible();
  await toggle.press("Space");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await assertCleanLayout(page, "mixed roles");
});

test("opens Advanced across the full width of the build dialog @mobile", async ({
  page,
  isMobile,
}) => {
  const { projectPath } = await seededPlaces(page);
  await page.goto(`${projectPath}/builds`);
  await page.getByRole("button", { name: "New build", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "New build" });
  await checkTaskSurface(dialog);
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
  if (isMobile) {
    const box = await boxOf(close);
    await page.touchscreen.tap(box.x + box.width / 2 - 21, box.y + box.height / 2);
  } else await close.click();
  await expect(dialog).toHaveCount(0);
});

/** The seeded `world` volume's row in a project's volume list, and its compact disclosure. */
const worldRow = (page: Page, name = "world") => {
  const row = page
    .getByRole("list", { name: "Volumes" })
    .getByRole("listitem")
    .filter({ has: page.getByRole("button", { name: `Actions for ${name}`, exact: true }) });
  return { row, details: row.getByRole("button", { name: `Details for ${name}`, exact: true }) };
};

test("gives storage, mount and backup policy their own lines on narrow volumes @mobile", async ({
  page,
  isMobile,
}) => {
  const { projectPath } = await seededPlaces(page);
  await page.setViewportSize({ width: isMobile ? 320 : 820, height: 840 });
  await page.goto(`${projectPath}/volumes`);
  const { row, details } = worldRow(page);
  const meter = row.getByRole("meter");
  const policy = row.getByRole("combobox", { name: "Backup policy for world" });
  const mount = row.getByRole("button", { name: "Copy mount path" });
  const actions = row.getByRole("button", { name: "Actions for world" });
  // Collapsed: the title, reading and actions stay; the policy, its note and the mount wait.
  await expect(details).toHaveAttribute("aria-expanded", "false");
  await expect(meter).toBeVisible();
  await expect(actions).toBeVisible();
  await expect(policy).toBeHidden();
  await expect(mount).toBeHidden();
  await waitUntilSettled(page);
  const collapsed = await boxOf(row);
  const title = await boxOf(details);
  expect(title.y + title.height).toBeLessThanOrEqual((await boxOf(meter)).y);
  // Copying is still available without opening the details.
  await actions.click();
  await expect(page.getByRole("menuitem", { name: "Copy volume name" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(actions).toBeFocused();
  await expect(details).toHaveAttribute("aria-expanded", "false");
  // Clicking anywhere on the reading opens the same disclosure, even at the edges.
  const disk = await boxOf(meter);
  await page.mouse.click(disk.x + disk.width / 2, disk.y + disk.height / 2);
  await expect(details).toHaveAttribute("aria-expanded", "true");
  await waitUntilSettled(page);
  const expanded = await boxOf(row);
  await page.mouse.click(expanded.x + 3, expanded.y + expanded.height - 4);
  await expect(details).toHaveAttribute("aria-expanded", "false");
  await waitUntilSettled(page);
  // The name itself opens the details.
  await details.getByText("world", { exact: true }).click();
  await expect(details).toHaveAttribute("aria-expanded", "true");
  await expect(mount).toBeVisible();
  await expect(policy).toBeEnabled();
  await waitUntilSettled(page);
  const bar = await boxOf(meter);
  const picker = await boxOf(policy);
  expect(picker.y - bar.y - bar.height).toBeGreaterThanOrEqual(12);
  await policy.click();
  await expect(page.getByRole("listbox")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(policy).toBeFocused();
  await actions.click();
  await expect(page.getByRole("menuitem", { name: "Change disk limit…" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(actions).toBeFocused();
  await expect(details).toHaveAttribute("aria-expanded", "true");

  const original = await boxOf(row);
  const server = "minecraft-survival-production";
  const path = "/data/servers/minecraft/overworld";
  await page.route("**/v1/projects/*/volumes", async (route) => {
    const response = await route.fetch();
    const data = (await response.json()) as Schemas["VolumeList"];
    const volume = data.volumes.find((v) => v.name === "world");
    if (!volume) throw new Error("Missing world volume");
    volume.name = "mine-survival-production-data";
    volume.mounters = volume.mounters.map((m) => ({ ...m, unitName: server, target: path }));
    await route.fulfill({ response, json: data });
  });
  await page.reload();
  const long = worldRow(page, "mine-survival-production-data");
  const longRow = long.row;
  await expect(long.details).toHaveAttribute("aria-expanded", "false");
  await waitUntilSettled(page);
  // A long name stays on one line, collapsed or not.
  expect((await boxOf(longRow)).height).toBeCloseTo(collapsed.height, 0);
  await long.details.click();
  await expect(long.details).toHaveAttribute("aria-expanded", "true");
  const copyServer = longRow.getByRole("button", { name: "Copy server name" });
  const copyPath = longRow.getByRole("button", { name: "Copy mount path" });
  await expect(copyServer.getByText("Mounted on", { exact: true })).toBeVisible();
  await expect(copyPath.getByText("Mount path", { exact: true })).toBeVisible();
  await waitUntilSettled(page);
  expect((await boxOf(longRow)).height).toBeCloseTo(original.height, 0);
  expect(await longRow.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  const nameBox = await boxOf(long.details);
  const serverBox = await boxOf(copyServer);
  const pathBox = await boxOf(copyPath);
  const meterBox = await boxOf(longRow.getByRole("meter"));
  const policyBox = await boxOf(longRow.getByRole("combobox"));
  expect(nameBox.y + nameBox.height).toBeLessThanOrEqual(meterBox.y);
  expect(serverBox.y).toBeGreaterThanOrEqual(meterBox.y + meterBox.height);
  expect(serverBox.y + serverBox.height).toBeLessThanOrEqual(pathBox.y);
  expect(pathBox.y + pathBox.height).toBeLessThanOrEqual(policyBox.y);
  for (const box of [serverBox, pathBox]) {
    expect(box.width).toBeGreaterThanOrEqual(meterBox.width);
    if (isMobile) expect(box.height).toBeGreaterThanOrEqual(44);
  }
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  const clipboard = () => page.evaluate(() => navigator.clipboard.readText());
  await copyServer.click({ position: { x: serverBox.width - 3, y: serverBox.height / 2 } });
  await expect.poll(clipboard).toBe(server);
  await copyPath.getByText(path, { exact: true }).click();
  await expect.poll(clipboard).toBe(path);
  await expect(page.getByRole("dialog", { name: /^Mounts for/u })).toHaveCount(0);
  await expect(page.getByRole("tooltip")).toHaveCount(0);
  await expect(long.details).toHaveAttribute("aria-expanded", "true");
});

test("toggles a compact volume's details by keyboard and shows the wide grid once it fits @mobile", async ({
  page,
  isMobile,
}) => {
  const { projectPath } = await seededPlaces(page);
  await page.setViewportSize({ width: isMobile ? 320 : 820, height: 840 });
  await page.goto(`${projectPath}/volumes`);
  const { row, details } = worldRow(page);
  const policy = row.getByRole("combobox", { name: "Backup policy for world" });
  const mount = row.getByRole("button", { name: "Copy mount path" });
  const scheduled = row.getByRole("img", { name: "Backups scheduled" });
  await expect(details).toHaveAttribute("aria-expanded", "false");
  await expect(scheduled).toBeVisible();
  await expect(details).toHaveAccessibleDescription("Backups scheduled");
  await details.focus();
  await page.keyboard.press("Enter");
  await expect(details).toHaveAttribute("aria-expanded", "true");
  await expect(details).toBeFocused();
  await expect(policy).toBeVisible();
  await expect(mount).toBeVisible();
  await page.keyboard.press("Space");
  await expect(details).toHaveAttribute("aria-expanded", "false");
  await expect(details).toBeFocused();
  await expect(policy).toBeHidden();
  await expect(mount).toBeHidden();

  // The wide grid shows every column without a disclosure, collapsed or not.
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(details).toBeHidden();
  await expect(scheduled).toBeHidden();
  await expect(policy).toBeVisible();
  await expect(row.getByRole("link", { name: "paper" })).toBeVisible();
  await expect(row.getByRole("button", { name: "Copy mount path" })).toBeVisible();
  await expect(row.getByRole("button", { name: "Copy volume name" })).toBeVisible();
  await row.getByRole("button", { name: "Actions for world" }).click();
  await expect(page.getByRole("menuitem", { name: "Change disk limit…" })).toBeVisible();
  await page.keyboard.press("Escape");

  // Without a policy, the compact title has no schedule mark.
  await page.route("**/v1/projects/*/volumes", async (route) => {
    const response = await route.fetch();
    const data = (await response.json()) as Schemas["VolumeList"];
    for (const volume of data.volumes) volume.backupPolicyId = null;
    await route.fulfill({ response, json: data });
  });
  await page.setViewportSize({ width: isMobile ? 320 : 820, height: 840 });
  await page.reload();
  await expect(details).toHaveAttribute("aria-expanded", "false");
  await expect(row.getByRole("meter")).toBeVisible();
  await expect(scheduled).toHaveCount(0);
});

test.describe("Volume policy on touch screens", () => {
  test.use({ hasTouch: true });
  test("aligns the managed policy without stealing taps from the mount @mobile", async ({
    page,
    isMobile,
  }) => {
    const { projectPath } = await seededPlaces(page);
    await page.setViewportSize({ width: isMobile ? 320 : 820, height: 840 });
    await page.route("**/v1/projects/*/volumes", async (route) => {
      const response = await route.fetch();
      const data = (await response.json()) as Schemas["VolumeList"];
      for (const volume of data.volumes) volume.includeManagedFiles = true;
      await route.fulfill({ response, json: data });
    });
    await page.goto(projectPath + "/volumes");
    const { row, details } = worldRow(page);
    const picker = row.getByRole("combobox", { name: "Backup policy for world" });
    const label = row.getByText("Backup policy", { exact: true });
    const note = row.getByText("Managed files in backups");
    await expect(details).toHaveAttribute("aria-expanded", "false");
    await expect(note).toBeHidden();
    const meter = await boxOf(row.getByRole("meter"));
    await page.touchscreen.tap(meter.x + 4, meter.y + meter.height / 2);
    await expect(details).toHaveAttribute("aria-expanded", "true");
    await expect(picker).toBeEnabled();
    await expect(note).toBeVisible();
    await waitUntilSettled(page);
    const field = await boxOf(picker);
    const caption = await boxOf(label);
    expect.soft(caption.y + caption.height / 2).toBeCloseTo(field.y + field.height / 2, 0);
    expect.soft((await boxOf(note)).x).toBeCloseTo(field.x, 0);
    await expect.soft(picker).toHaveCSS("font-size", "14px");
    const mount = row.getByRole("button", { name: "Copy mount path" });
    const bounds = await boxOf(mount);
    await page.context().grantPermissions(["clipboard-write"]);
    const x = field.x + field.width / 2;
    await page.touchscreen.tap(x, bounds.y + bounds.height - 1);
    await expect(mount).toHaveAttribute("data-copied", "");
    await expect(page.getByRole("dialog", { name: /^Mounts for/u })).toHaveCount(0);
    await page.touchscreen.tap(x, field.y + field.height / 2 - 21);
    await expect(page.getByRole("listbox")).toBeVisible();
  });
});

test("retrying a partial scan keeps the volume controls in place @mobile", async ({ page }) => {
  const { projectPath } = await seededPlaces(page);
  await page.setViewportSize({ width: 320, height: 640 });
  let partial = true;
  await page.route("**/v1/volumes/*/usage", async (route) => {
    const response = await route.fetch();
    const data = (await response.json()) as Schemas["VolumeUsageSnapshot"];
    if (partial) data.usage.unmeasured = { reason: "time", path: "region" };
    await route.fulfill({ response, json: data });
  });
  await page.goto(projectPath + "/volumes");
  const { row, details } = worldRow(page);
  const retry = row.getByRole("button", { name: "Retry disk usage for world" });
  const picker = row.getByRole("combobox", { name: "Backup policy for world" });
  const actions = row.getByRole("button", { name: "Actions for world", exact: true });
  // Collapsed, the retry still shows and answers without opening the details.
  await expect(details).toHaveAttribute("aria-expanded", "false");
  await expect(retry).toBeVisible();
  await expect(picker).toBeHidden();
  await waitUntilSettled(page);
  const target = await boxOf(retry);
  expect(Math.min(target.width, target.height)).toBeGreaterThanOrEqual(44);
  await expect.soft(retry).toHaveCSS("text-align", "right");
  const menu = await boxOf(actions);
  const retried = page.waitForResponse((r) => r.url().endsWith("/usage"));
  await retry.click();
  await retried;
  await expect(retry).toBeEnabled();
  await expect(details).toHaveAttribute("aria-expanded", "false");
  expect(await boxOf(actions)).toEqual(menu);
  await actions.click();
  await page.getByRole("menuitem", { name: "Change disk limit…" }).click();
  const dialog = page.getByRole("dialog", { name: "Disk limit for world" });
  const inDialog = dialog.getByRole("button", { name: "Retry disk usage for world" });
  await expect(inDialog).toBeVisible();
  const box = await boxOf(inDialog);
  expect.soft(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();
  await details.click();
  await expect(picker).toBeVisible();
  await waitUntilSettled(page);
  const before = await boxOf(picker);
  partial = false;
  await retry.click({ position: { x: target.width - 3, y: target.height - 3 } });
  await expect(retry).toBeHidden();
  await expect(row.getByRole("meter", { name: "Disk used by world" })).toBeVisible();
  await expect(details).toHaveAttribute("aria-expanded", "true");
  expect((await boxOf(picker)).y).toBeCloseTo(before.y, 0);
});

test("collapsed navigation links reach both sides of the rail @mobile", async ({ page }) => {
  const { orgPath } = await seededPlaces(page);
  await page.setViewportSize({ width: 930, height: 900 });
  await page.goto(orgPath);
  const rail = page.locator('[data-slot="sidebar-container"]');
  await page.locator('[data-slot="sidebar-trigger"]').first().click();
  await expect(page.locator('[data-collapsible="icon"]')).toBeVisible();
  const project = rail.locator("[data-sidebar-project] a").first();
  await expect(project).toBeVisible();
  await waitUntilSettled(page);
  await expect
    .poll(() =>
      rail.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        const links = el.querySelectorAll('a[data-sidebar="menu-button"]');
        return Array.from(links)
          .filter((link) => {
            const r = link.getBoundingClientRect();
            if (!r.width || r.y < 0 || r.bottom > innerHeight) return false;
            return [rect.left + 2, rect.right - 3].some(
              (x) => !link.contains(document.elementFromPoint(x, r.y + r.height / 2)),
            );
          })
          .map((link) => link.textContent);
      }),
    )
    .toEqual([]);
  const target = await project.evaluate((el) => (el as HTMLAnchorElement).href);
  const box = await boxOf(project);
  const bounds = await boxOf(rail);
  await page.mouse.click(bounds.x + 2, box.y + box.height / 2);
  await expect(page).toHaveURL(target);
});

test("centres a filtered server count without shifting the search field @mobile", async ({
  page,
}) => {
  const { projectPath } = await seededPlaces(page);
  await page.goto(projectPath);
  const servers = page.getByRole("region", { name: "Servers" });
  const heading = servers.getByRole("heading", { name: /^Servers/u });
  const filter = servers.getByRole("textbox", { name: "Filter by name or status" });
  await expect(heading).toBeVisible();
  await waitUntilSettled(page);
  const before = await boxOf(filter);
  await filter.fill("paper");
  await expect(heading).toHaveAccessibleName("Servers 1");
  expect((await boxOf(filter)).x).toEqual(before.x);
  await expect(heading).toHaveCSS("align-items", "baseline");
  const offset = await heading.evaluate((el) => {
    const slot = el.querySelector("span");
    const count = slot?.lastElementChild;
    if (!slot || !count) throw new Error("Missing server count");
    // Reserve room for two digits even when the small test project only has a few servers.
    slot.style.minWidth = "2ch";
    const text = document.createRange();
    text.selectNodeContents(count);
    const centre = (rect: DOMRect) => rect.left + rect.width / 2;
    const dx = centre(text.getBoundingClientRect()) - centre(slot.getBoundingClientRect());
    slot.style.removeProperty("min-width");
    return Math.abs(dx);
  });
  expect(offset).toBeLessThan(0.5);
});

test("sticks older log dates just below the search toolbar @mobile", async ({ page }) => {
  // Today has no date heading. A fresh fake node only has today's entries.
  await page.route("**/v1/system/logs?*", (route) =>
    route.fulfill({
      json: {
        entries: [
          {
            timestamp: "2024-01-01T10:00:00Z",
            level: "INFO",
            message: "Started",
            raw: "Started",
            annotations: null,
            cause: null,
          },
        ],
        counts: { debug: 0, info: 1, warn: 0, error: 0 },
        nextCursor: null,
      },
    }),
  );
  await page.goto("/node/logs");
  const header = page.locator('[data-slot="header-bar"]').filter({ has: page.getByRole("search") });
  const day = page
    .getByRole("list", { name: "Log lines, newest first" })
    .locator(".sticky")
    .first();
  await expect(day).toBeVisible();
  const offset = await day.evaluate((el) => Number.parseFloat(getComputedStyle(el).top));
  expect(Math.abs((await boxOf(header)).height - offset)).toBeLessThanOrEqual(1);
});

test("keeps the desktop filter row compact on a 930px touch screen @mobile", async ({ page }) => {
  const places = await seededPlaces(page);
  await page.setViewportSize({ width: 930, height: 840 });
  await page.goto(places.orgPath);
  await waitUntilSettled(page);
  const picker = page.getByRole("group", { name: "Project view" });
  const filter = page.locator("[data-quick-filter]");
  const menu = page.getByRole("button", { name: /Filter by state/u });
  await expect(filter).toHaveCSS("height", "32px");
  await expect(picker).toHaveCSS("height", "32px");
  await expect(menu).toHaveCSS("height", "32px");
  const resting = await boxOf(picker);
  await menu.click();
  await page.getByRole("menuitem", { name: "Running", exact: true }).click();
  await expect(page.getByRole("button", { name: "Clear", exact: true })).toBeVisible();
  expect(await boxOf(picker)).toEqual(resting);
  const list = picker.getByRole("button", { name: "List view" });
  const position = await boxOf(list);
  const touch = await page.evaluate(() => matchMedia("(any-pointer: coarse)").matches);
  if (touch) {
    await page.touchscreen.tap(
      position.x + position.width / 2,
      position.y + position.height / 2 + 20,
    );
  } else {
    await list.click();
  }
  await expect(list).toHaveAttribute("aria-pressed", "true");
  await page.reload();
  await expect(list).toHaveAttribute("aria-pressed", "true");
});

test("keeps Fleet links, meter fills and selected views visible in forced colours", async ({
  page,
}) => {
  const places = await seededPlaces(page);
  await page.emulateMedia({ forcedColors: "active" });
  await page.goto(places.orgPath);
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

test(
  "preserves layout stability across filter typing, section switches, and dialogs",
  { tag: "@mobile" },
  async ({ page }) => {
    const places = await seededPlaces(page);

    // Server header stays vertically stable across section navigation.
    await page.goto(`${places.serverPath}/settings`);
    await waitUntilSettled(page);
    const heading = page.locator("main h1").first();
    const settingsHeading = await boxOf(heading);
    await page.goto(`${places.serverPath}/network`);
    await waitUntilSettled(page);
    const networkHeading = await boxOf(heading);
    expect(
      Math.abs(networkHeading.y - settingsHeading.y),
      "server heading y stability",
    ).toBeLessThanOrEqual(2);

    // Dialog fits cleanly inside viewport and stays above a simulated mobile keyboard.
    await page.goto(`${places.serverPath}/access`);
    await waitUntilSettled(page);
    await page.getByRole("button", { name: "Invite", exact: true }).first().click();
    const dialog = page.getByRole("dialog").first();
    await expect(dialog).toBeVisible();
    // Visibility precedes the end of the opening zoom. Wait for the final bounds,
    // including the translate transform used to centre the dialog.
    await dialog.evaluate(async (el) => {
      await Promise.all(el.getAnimations().map((animation) => animation.finished));
    });
    const viewport = page.viewportSize()!;
    const dialogBox = await boxOf(dialog);
    expect(dialogBox.x).toBeGreaterThanOrEqual(0);
    expect(dialogBox.y).toBeGreaterThanOrEqual(0);
    expect(dialogBox.x + dialogBox.width).toBeLessThanOrEqual(viewport.width + 1);
    expect(dialogBox.y + dialogBox.height).toBeLessThanOrEqual(viewport.height + 1);

    if (isCompactViewport(page)) {
      await page.setViewportSize({ width: 320, height: 710 });
      await waitUntilSettled(page);
      await setSimulatedKeyboardHeight(page, 450);
      await expect(page.locator("html")).toHaveCSS("--visible-height", "450px");
      await waitUntilSettled(page);
      const keyboardDialogBox = await boxOf(dialog);
      expect(keyboardDialogBox.y + keyboardDialogBox.height).toBeLessThanOrEqual(450.5);
      await setSimulatedKeyboardHeight(page, null);
    }
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
  },
);

test("the dock blurs detail while letting the underlying colour through @mobile", async ({
  page,
}) => {
  test.skip(!isCompactViewport(page), "the dock is mobile only");
  await page.goto("/");
  const pill = page.locator("[data-phone-dock] [data-destinations]");
  await expect(pill).toBeVisible();
  await waitUntilSettled(page);
  // Paint a sharp pattern behind the dock. A computed blur alone can still be hidden by an opaque fill.
  await pill.evaluate((element) => {
    const layer = document.createElement("div");
    layer.id = "dock-underlay";
    layer.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:9";
    element.parentElement?.before(layer);
  });
  const sample = async (background: string) => {
    await page.locator("#dock-underlay").evaluate((el, fill) => {
      el.style.background = fill;
    }, background);
    const png = await pill.screenshot({ scale: "css", animations: "disabled" });
    return page.evaluate(async (bytes) => {
      const image = await createImageBitmap(
        new Blob([new Uint8Array(bytes)], { type: "image/png" }),
      );
      const context = document.createElement("canvas").getContext("2d");
      if (!context) throw new Error("Missing canvas context");
      context.drawImage(image, 0, 0);
      // Sample clear glass between the selected tab and the Activity icon.
      const strip = context.getImageData(
        Math.floor(image.width * 0.58),
        Math.floor(image.height / 2),
        12,
        1,
      );
      const red = Array.from(strip.data).filter((_, i) => i % 4 === 0);
      return { min: Math.min(...red), max: Math.max(...red) };
    }, Array.from(png));
  };
  const dark = await sample("black");
  const bright = await sample("white");
  const stripes = await sample("repeating-linear-gradient(90deg, black 0 2px, white 2px 4px)");
  expect(bright.min - dark.max).toBeGreaterThan(35);
  expect(stripes.max - stripes.min).toBeLessThan(10);
  expect(stripes.min).toBeGreaterThan(dark.max + 10);
  expect(stripes.max).toBeLessThan(bright.min - 10);
  await page.emulateMedia({ contrast: "more" });
  await expect(pill).toHaveCSS("backdrop-filter", "none");
  await page.emulateMedia({ contrast: "no-preference", forcedColors: "active" });
  await expect(pill).toHaveCSS("backdrop-filter", "none");
});

test("distinguishes dock focus from the selected page in forced colours @mobile", async ({
  page,
}) => {
  test.skip(!isCompactViewport(page), "the dock is mobile only");
  await page.goto("/");
  const dock = page.getByRole("navigation", { name: "Main", exact: true });
  const fleet = dock.getByRole("link", { name: "Fleet" });
  const activity = dock.getByRole("link", { name: "Activity" });
  await fleet.focus();
  await page.keyboard.press("Tab");
  await expect(activity).toBeFocused();
  await expect(activity).toHaveCSS("outline-style", "solid");
  await expect(activity).toHaveCSS("outline-width", "2px");
  const gap = await dock.evaluate((nav) => {
    const pill = nav.querySelector("[data-destinations]")?.getBoundingClientRect();
    const jump = nav.querySelector("button")?.getBoundingClientRect();
    if (!pill || !jump) return false;
    const target = document.elementFromPoint(
      (pill.right + jump.left) / 2,
      jump.top + jump.height / 2,
    );
    return target !== null && !nav.contains(target);
  });
  expect(gap).toBe(true);
  await page.emulateMedia({ forcedColors: "active" });
  await expect(activity).toHaveCSS("outline-style", "dashed");
  await expect(fleet).toHaveAttribute("aria-current", "page");
  await expect(fleet).toHaveCSS("outline-style", "solid");
  await page.keyboard.press("Tab");
  await expect(dock.getByRole("button", { name: "Jump to server" })).toHaveCSS(
    "outline-style",
    "solid",
  );
});

const watchLayout = async (page: Page) => {
  await page.addInitScript(() => {
    const shifts: Array<number> = [];
    Object.assign(window, { shifts });
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) if ("value" in entry) shifts.push(Number(entry.value));
    }).observe({ type: "layout-shift", buffered: true });
  });
};

const expectStableLayout = async (page: Page) => {
  const moved = await page.evaluate(() =>
    (window as unknown as { shifts: ReadonlyArray<number> }).shifts.reduce((a, b) => a + b, 0),
  );
  expect(moved, "cumulative layout shift").toBeLessThan(0.01);
};

test("keeps a short project link stable while counts and readings arrive @mobile", async ({
  page,
}) => {
  const { projectPath } = await seededPlaces(page);
  await watchLayout(page);
  await page.route("**/v1/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    const delay = pathname.endsWith("/projects")
      ? 350
      : pathname.endsWith("/units")
        ? 550
        : pathname.endsWith("/volumes")
          ? 750
          : 0;
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    await route.continue();
  });
  await page.goto(panelHref(projectPath));
  const servers = page.getByRole("region", { name: "Servers" });
  const paper = servers.getByRole("link", { name: "paper", exact: true });
  await expect(paper).toBeVisible();
  await waitUntilSettled(page);
  const position = await boxOf(paper);
  await expect(servers.getByRole("button", { name: /^Network,/u })).toContainText(/B\/s/u, {
    timeout: 15000,
  });
  await waitUntilSettled(page);
  expect((await boxOf(paper)).y).toBe(position.y);
  await expectStableLayout(page);
  await page.unrouteAll({ behavior: "wait" });
});

test("lands on Fleet in one step, however late each read answers @mobile", async ({ page }) => {
  test.skip(!isCompactViewport(page), "the desktop home keeps its tiles");
  await watchLayout(page);
  let reads = 0;
  await page.route("**/v1/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname.includes("events")) return route.continue();
    reads += 1;
    const late = 100 + ((reads * 137) % 300);
    const answer = await route.fetch();
    // A server that needs attention adds an incident and opens its project: the worst case.
    const body = pathname.endsWith("/units")
      ? (await answer.text()).replace('"observedState":"running"', '"observedState":"halted"')
      : await answer.body();
    await new Promise((resolve) => setTimeout(resolve, late));
    await route.fulfill({ response: answer, body });
  });
  await page.goto("/");
  const incidents = page.getByRole("region", { name: "Incidents" });
  await expect(incidents.getByRole("link")).toHaveCount(1);
  await expect(page.getByRole("link", { name: "Open survival", exact: true })).toBeVisible();
  await waitUntilSettled(page);
  await expectStableLayout(page);
  await page.unrouteAll({ behavior: "wait" });
});

test("keeps what was typed when the organisation is confirmed late @mobile", async ({ page }) => {
  test.skip(!isCompactViewport(page), "only the phone starts before the list answers");
  const places = await seededPlaces(page);
  let confirm = () => {};
  const held = new Promise<void>((resolve) => (confirm = resolve));
  await page.route("**/v1/orgs", async (route) => {
    await held;
    await route.continue();
  });
  // A page in the organisation remembers it, so "/" opens it before the list has answered.
  await page.goto(places.orgPath);
  await waitUntilSettled(page);
  await expect(page.getByRole("heading", { name: places.orgName, level: 1 })).toBeVisible();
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

test("spans the page with the lost connection, below which it moves as one @mobile", async ({
  page,
  context,
}) => {
  test.skip(!isCompactViewport(page), "desktop shows a pill in its bar");
  const places = await seededPlaces(page);
  await page.goto(places.orgPath);
  await waitUntilSettled(page);
  await context.setOffline(true);
  const strip = page.getByRole("status").filter({ hasText: "Offline" });
  await expect(strip).toBeVisible();
  const box = await boxOf(strip);
  expect([box.x, box.y, box.width]).toEqual([0, 0, page.viewportSize()!.width]);
  await context.setOffline(false);
  await expect(strip).toHaveCount(0);
});

test("aligns budget amounts with the rail and centres Unlimited below @mobile", async ({
  page,
}) => {
  const places = await seededPlaces(page);
  if (isCompactViewport(page)) await page.setViewportSize({ width: 360, height: 800 });
  await page.goto(places.orgPath + "/budget");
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
});

test("centres resource labels on their ticks @mobile", async ({ page }) => {
  const places = await seededPlaces(page);
  if (isCompactViewport(page)) await page.setViewportSize({ width: 320, height: 640 });
  await page.goto(places.orgPath + "/budget");
  await page.getByRole("button", { name: "Edit budget", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Edit budget" });
  const ticks = dialog.locator('[data-slot="resource-tick"]');
  const stops = dialog.locator('[data-slot="resource-stops"] button');
  await expect(stops.first()).toBeVisible();
  await expect(stops).toHaveCount(await ticks.count());
  for (const [index, stop] of (await stops.all()).entries()) {
    if (!(await stop.isVisible())) continue;
    const label = await boxOf(stop);
    const tick = await boxOf(ticks.nth(index));
    expect(
      Math.abs(label.x + label.width / 2 - (tick.x + tick.width / 2)),
      await stop.innerText(),
    ).toBeLessThan(0.5);
  }
});

test("Unlimited keeps a precise limit visible and restores it @mobile", async ({ page }) => {
  const places = await seededPlaces(page);
  if (isCompactViewport(page)) await page.setViewportSize({ width: 320, height: 640 });
  await page.goto(places.orgPath + "/budget");
  await page.getByRole("button", { name: "Edit budget", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Edit budget" });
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
});

const touchOn =
  (session: CDPSession) =>
  (type: "touchStart" | "touchMove" | "touchEnd", x = 0, y = 0) =>
    session.send("Input.dispatchTouchEvent", {
      type,
      touchPoints: type === "touchEnd" ? [] : [{ x, y }],
    });

test("keeps the active step and its neighbours in view @mobile", async ({ page }) => {
  test.skip(!isCompactViewport(page), "phone stepper");
  const { projectPath } = await seededPlaces(page);
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto(projectPath + "/new");
  const main = page.getByRole("main");
  const steps = main.getByRole("navigation", { name: "Steps" });
  const visible = () =>
    steps.evaluate((nav) => {
      const r = nav.getBoundingClientRect();
      return [...nav.querySelectorAll("button")]
        .filter((button) => {
          const b = button.getBoundingClientRect();
          return b.right > r.left + 10 && b.left < r.right - 10;
        })
        .map((button) => button.textContent);
    });
  await main.getByRole("button", { name: "Git repository" }).click();
  await expect.poll(visible).toEqual(["Source", "Git", "Basics"]);
  await main.getByRole("button", { name: "Back", exact: true }).click();
  await main.getByRole("button", { name: "Custom image" }).click();
  await main.getByLabel("Image", { exact: true }).fill("ghcr.io/acme/app:1");
  await main.getByLabel("Name", { exact: true }).fill("demo");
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

test("phone forms meet the keyboard, reveal the focused field and dismiss by swiping the header @mobile", async ({
  page,
}) => {
  test.skip(!isCompactViewport(page), "requires touch input");
  const { orgPath } = await seededPlaces(page);
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto(orgPath);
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
  await page.route("**/v1/projects/*/units", async (route) => {
    const response = await route.fetch();
    const data = (await response.json()) as { units: Schemas["Unit"][] };
    const first = data.units[0];
    if (first)
      data.units.push(
        ...Array.from({ length: 7 }, (_, i) => ({
          ...first,
          id: first.id + "-" + i,
          name: "instance-" + i,
        })),
      );
    await route.fulfill({ response, json: data });
  });
  await page.goto(orgPath + "/members");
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

test("scrolling over the CPU slider preserves the budget @mobile", async ({ page }) => {
  test.skip(!isCompactViewport(page), "requires touch input");
  const places = await seededPlaces(page);
  await page.setViewportSize({ width: 320, height: 480 });
  await page.goto(places.orgPath + "/budget");
  await page.getByRole("button", { name: "Edit budget", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Edit budget" });
  const range = dialog.getByRole("slider", { name: "CPU" });
  const amount = dialog.getByRole("spinbutton", { name: "CPU" });
  const unlimited = dialog.getByRole("checkbox", { name: "Unlimited" }).first();
  const viewport = dialog.locator("[data-slot=scroll-area-viewport]").first();
  const session = await page.context().newCDPSession(page);
  const touch = touchOn(session);
  try {
    await unlimited.uncheck();
    for (const value of ["2", "3", "Unlimited"]) {
      if (value === "Unlimited") await unlimited.check();
      else await amount.fill(value);
      await viewport.evaluate((el) => {
        el.scrollTop = 0;
      });
      const box = await boxOf(range);
      const x = box.x + box.width * 0.25;
      const y = box.y + box.height / 2;
      await touch("touchStart", x, y);
      for (const up of [10, 25, 40, 55, 70]) await touch("touchMove", x, y - up);
      await touch("touchEnd");
      await expect.poll(() => viewport.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
      if (value === "Unlimited") await expect(unlimited).toBeChecked();
      else await expect(amount).toHaveValue(value);
    }
    await range.tap({ position: { x: 8, y: 16 } });
    await expect(unlimited).not.toBeChecked();
    await expect(amount).toHaveValue("0.25");
  } finally {
    await session.detach();
  }
});

test.describe("in motion", () => {
  test.use({ reducedMotion: "no-preference" });

  test("animates Advanced in both directions @mobile", async ({ page }) => {
    const { projectPath } = await seededPlaces(page);
    await page.goto(projectPath + "/builds");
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

  test("scrolls a project's servers into view as they open @mobile", async ({ page }) => {
    test.skip(!isCompactViewport(page), "desktop projects do not unfold");
    await page.setViewportSize({ width: 390, height: 420 });
    await page.goto("/");
    const project = page.getByRole("main").getByRole("button", { name: /^survival\b/u });
    await waitUntilSettled(page);
    if ((await project.getAttribute("aria-expanded")) === "true") await project.click();
    await expect(project).toHaveAttribute("aria-expanded", "false");
    await project.click();
    const paper = page.getByRole("link", { name: /^paper\b/u });
    await expect(paper).toBeInViewport({ ratio: 1 });
    const dock = await boxOf(page.getByRole("navigation", { name: "Main", exact: true }));
    await expect
      .poll(async () => {
        const row = await boxOf(paper);
        return row.y + row.height;
      })
      .toBeLessThanOrEqual(dock.y);
    await expect(project).toBeInViewport();
  });

  test("slides deeper screens in from the right and back from the left @mobile", async ({
    page,
  }) => {
    test.skip(!isCompactViewport(page), "desktop keeps its frame");
    await page.addInitScript(() => {
      const slides: Array<string> = [];
      Object.assign(window, { slides });
      const animate: Element["animate"] = Reflect.get(Element.prototype, "animate");
      Element.prototype.animate = function (frames, options) {
        const first = Array.isArray(frames) ? frames[0]?.["translate"] : undefined;
        if (typeof first === "string") slides.push(first);
        return animate.call(this, frames, options);
      };
    });
    const places = await seededPlaces(page);
    await page.goto(places.projectPath);
    await waitUntilSettled(page);
    await page.getByRole("main").getByRole("link", { name: "paper", exact: true }).click();
    await expect(page.getByRole("heading", { name: "paper", level: 1 })).toBeVisible();
    await page.goBack();
    await expect(page.getByRole("heading", { name: "survival", level: 1 })).toBeVisible();
    const slides = await page.evaluate(
      () => (window as unknown as { slides: ReadonlyArray<string> }).slides,
    );
    expect(slides).toEqual(["1.5rem 0", "-1.5rem 0"]);
  });

  test("keeps a chart's reading where a finger left it @mobile", async ({ page }) => {
    test.skip(!isCompactViewport(page), "a mouse hovers instead");
    const places = await seededPlaces(page);
    await page.goto(places.projectPath);
    await page.getByRole("main").getByRole("link", { name: "paper", exact: true }).click();
    const chart = page.getByRole("img", { name: /^CPU usage/u });
    const tip = page.locator("[data-slot=chart-tip]");
    const stamp = tip.locator("div").first();
    const session = await page.context().newCDPSession(page);
    const touch = touchOn(session);

    // Both an hour at rest and a live minute, whose clock never stops.
    for (const range of ["1h", "1m"]) {
      await page.getByRole("combobox", { name: "Time range" }).click();
      await page.getByRole("option", { name: range, exact: true }).click();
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
      const at = (await stamp.textContent()) ?? "";
      await clears(box.y);

      if (range === "1m") {
        // The picked sample moves left with the line rather than sliding along it.
        const marker = chart.locator(":scope > div").last();
        const left = () =>
          marker.evaluate((node: HTMLElement) => Number.parseFloat(node.style.left));
        const from = await left();
        await expect.poll(left).toBeLessThan(from);
      }

      // A scroll that starts on another chart is not a press on it.
      const other = await boxOf(page.getByRole("img", { name: /^Network I\/O/u }));
      const scroller = page.locator("main [data-slot=scroll-area-viewport]").first();
      await touch("touchStart", other.x + 60, other.y + 20);
      for (const up of [10, 25, 40, 55]) await touch("touchMove", other.x + 60, other.y + 20 - up);
      await touch("touchEnd");
      await scroller.evaluate((node) => node.scrollTo({ top: 0, behavior: "instant" }));
      await expect(stamp).toHaveText(at);

      // A finger that strays upwards still reads the chart it is on, and the old pick stays gone.
      for (const name of [/^Memory usage/u, /^CPU usage/u]) {
        const next = await boxOf(page.getByRole("img", { name }));
        const before = await tip.textContent();
        await touch("touchStart", next.x + 40, next.y + 22);
        for (const by of [8, 18, 30, 45, 60])
          await touch("touchMove", next.x + 40 + by, next.y + 22 - by * 1.2);
        await touch("touchEnd");
        await expect(tip).toHaveCount(1);
        await expect(tip).toContainText(name.source.includes("Memory") ? "Memory" : "CPU");
        await expect(tip).not.toHaveText(before ?? "");
        expect(await scroller.evaluate((node) => node.scrollTop)).toBe(0);
      }

      await page.getByRole("main").getByRole("heading", { level: 1 }).tap();
      await expect(tip).toHaveCount(0);
    }
  });
});

test("scrolls a footerless phone sheet to the screen edge with the keyboard @mobile", async ({
  page,
}) => {
  test.skip(!isCompactViewport(page), "phone sheet only");
  const { orgPath } = await seededPlaces(page);
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto(orgPath + "/roles");
  await page.getByRole("button", { name: "Permission levels reference" }).tap();
  const sheet = page.getByRole("dialog", { name: "Permission levels" });
  const body = sheet.locator('[data-slot="scroll-area-viewport"]');
  await expect(body).toBeFocused();
  const viewport = await boxOf(body);
  expect(viewport.y + viewport.height).toBe(568);
  await page.keyboard.press("PageDown");
  await expect.poll(() => body.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
});

test("keeps Jump open through rotation and clears its query before closing @mobile", async ({
  page,
}) => {
  test.skip(!isCompactViewport(page), "starts from the phone dock");
  await page.goto("/");
  await page.getByRole("button", { name: "Jump to server" }).click();
  const jump = page.getByRole("dialog", { name: "Jump to server" });
  await checkTaskSurface(jump);
  const field = jump.getByRole("textbox");
  await expect(field).toBeFocused();
  await field.fill("paper");
  await page.setViewportSize({ width: 844, height: 390 });
  await expect(field).toBeFocused();
  await expect(field).toHaveValue("paper");
  await field.press("Escape");
  await expect(field).toHaveValue("");
  await expect(field).toBeFocused();
  await field.press("Escape");
  await expect(jump).toBeHidden();
  await expect(page.locator("header").getByRole("button", { name: /Search/u })).toBeFocused();
});

test("keeps Search usable when rotating across the phone breakpoint @mobile", async ({ page }) => {
  test.skip(!isCompactViewport(page), "starts from the phone dock");
  const places = await seededPlaces(page);
  await page.goto(places.orgPath);
  const jump = page.getByRole("button", { name: "Jump to server" });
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
  await page.setViewportSize({ width: 844, height: 390 });
  await expect(search).toHaveAttribute("data-slot", "sheet-content");
  await expect(input).toHaveValue("paper");
  await expect(input).toBeFocused();
  await expect(input).toHaveCSS("font-size", "16px");
  await expect(search.locator('[data-slot="input-group"]')).toHaveCSS("height", "44px");
  const list = await boxOf(search.locator('[data-slot="command-list"]'));
  expect(list.y + list.height).toBeCloseTo(390, 0);
  await page.keyboard.press("Escape");
  const desktop = page.locator("header").getByRole("button", { name: /Search/u });
  await expect(desktop).toBeFocused();

  await desktop.click();
  await expect(search).toHaveAttribute("data-slot", "dialog-content");
  await expect(input).toBeFocused();
  await page.setViewportSize({ width: 390, height: 844 });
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
});

test(
  "honours reduced motion and keeps small vector brand visuals stable",
  { tag: "@mobile" },
  async ({ page }) => {
    const places = await seededPlaces(page);
    await page.goto(places.orgPath);
    await waitUntilSettled(page);

    if (isCompactViewport(page)) {
      // Open the mobile sidebar sheet and verify reduced-motion disables slide transitions.
      await page.goto("/account");
      await waitUntilSettled(page);
      await page.getByRole("button", { name: "Toggle Sidebar" }).click();
      const sheet = page.locator('[data-slot="sidebar"][data-mobile="true"]');
      await expect(sheet).toBeVisible();
      const sheetMotion = await sheet.evaluate((node) => {
        const style = getComputedStyle(node);
        return { property: style.transitionProperty, duration: style.transitionDuration };
      });
      expect(sheetMotion.property === "none" || sheetMotion.duration === "0s").toBe(true);

      const logo = sheet.locator('[data-slot="alloco-logo"]');
      await expect(logo).toBeVisible();
      const brandColors = await logo.evaluate((node) =>
        [...node.querySelectorAll('[data-part="mark"] path')].map(
          (path) => getComputedStyle(path).fill,
        ),
      );
      expect(brandColors).toEqual([
        "rgb(250, 248, 245)",
        "rgb(255, 160, 189)",
        "rgb(74, 222, 128)",
      ]);

      await page.keyboard.press("Escape");
      await expect(sheet).toBeHidden();
      await page.keyboard.press("Control+k");
      const search = page.getByRole("dialog", { name: "Search" });
      await expect(search).toHaveAttribute("data-side", "bottom");
      await expect(search).toHaveCSS("transition-duration", "0s");
      await page.keyboard.press("Escape");
      await expect(search).toBeHidden();
      return;
    }

    // Desktop: verify sidebar & wordmark respect reduced motion and round-trip identically.
    const sidebarGap = page.locator('[data-slot="sidebar-gap"]');
    const sidebarContainer = page.locator('[data-slot="sidebar-container"]');
    await expect(sidebarGap).toBeAttached();
    await expect(sidebarContainer).toBeVisible();
    const motion = await page.evaluate(() => {
      const disabled = (selector: string) => {
        const node = document.querySelector<HTMLElement>(selector);
        if (node === null) return false;
        const style = getComputedStyle(node);
        return style.transitionProperty === "none" || style.transitionDuration === "0s";
      };
      return {
        gap: disabled('[data-slot="sidebar-gap"]'),
        container: disabled('[data-slot="sidebar-container"]'),
        logo: disabled('[data-slot="alloco-logo"]'),
      };
    });
    expect(motion).toEqual({ gap: true, container: true, logo: true });

    // Small non-text SVG visual stability: wordmark round-trip open -> collapsed -> open.
    const logo = page.locator('[data-slot="alloco-logo"]').first();
    await expect(logo).toHaveAttribute("data-open", "true");
    const openBox = await boxOf(logo);
    expect(Math.abs(openBox.width / openBox.height - 246 / 64)).toBeLessThan(0.15);
    const openBefore = await logo.screenshot({ animations: "disabled" });

    const toggle = page.getByRole("button", { name: "Toggle Sidebar" });
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(logo).toHaveAttribute("data-open", "false");
    const collapsedBox = await boxOf(logo);
    expect(Math.abs(collapsedBox.width - collapsedBox.height)).toBeLessThanOrEqual(2);

    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(logo).toHaveAttribute("data-open", "true");
    await waitUntilSettled(page);
    const openAfter = await logo.screenshot({ animations: "disabled" });
    expect(
      Buffer.compare(openBefore, openAfter),
      "wordmark pixels match after sidebar round-trip",
    ).toBe(0);

    // Verify dialog & command palette overlays suppress animations under reduced motion.
    await page
      .locator("header")
      .getByRole("button", { name: /^Search/u })
      .click();
    const dialogContent = page.locator('[data-slot="dialog-content"]').first();
    await expect(dialogContent).toBeVisible();
    const dialogAnim = await dialogContent.evaluate((node) => getComputedStyle(node).animationName);
    expect(dialogAnim).toBe("none");
    await page.keyboard.press("Escape");
    await expect(dialogContent).toBeHidden();
  },
);

test("keeps project actions and console tools independently tappable @mobile", async ({ page }) => {
  const { projectPath, serverPath } = await seededPlaces(page);
  for (const path of [
    projectPath + "/variables",
    projectPath + "/volumes",
    projectPath + "/builds",
    serverPath + "/console",
  ]) {
    await page.goto(path);
    await waitUntilSettled(page);
    await expect(page.locator("main [data-compact-control]:visible").first()).toBeVisible();
    await checkCompactControls(page);
  }
  await page.getByRole("button", { name: "Find in logs" }).click();
  await checkCompactControls(page);
});

test("keeps Find accessible as the console toolbar widens @mobile", async ({ page, isMobile }) => {
  const { serverPath } = await seededPlaces(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${serverPath}/console`);
  const find = page.getByRole("button", { name: "Find in logs" });
  await expect(find).toBeVisible();
  await waitUntilSettled(page);
  if (!isMobile) {
    await find.hover();
    await expect(page.locator('[data-slot="tooltip-content"]')).toHaveText("Find in logs");
  }
  await page.setViewportSize({ width: 700, height: 500 });
  await expect(find.getByText("Find in logs")).toBeVisible();
  await expect(page.locator('[data-slot="tooltip-content"]')).toHaveCount(0);
  await expect(find).toHaveCSS("margin-inline-start", "0px");
  await find.click();
  const previous = await boxOf(page.getByRole("button", { name: "Previous match" }));
  const next = await boxOf(page.getByRole("button", { name: "Next match" }));
  const wrap = await boxOf(page.getByRole("button", { name: "Wrap long lines" }));
  const stamps = await boxOf(page.getByRole("button", { name: "Show timestamps" }));
  expect(next.x - previous.x).toBe(44);
  expect(stamps.x - wrap.x).toBe(44);
  await checkCompactControls(page);
});

test("server actions keep toolbar sizing with mouse or touch @mobile", async ({ page }) => {
  const { serverPath } = await seededPlaces(page);
  await page.setViewportSize({ width: 930, height: 840 });
  await page.goto(serverPath);
  const group = page.getByRole("group", { name: "Server actions" });
  await expect(group.getByRole("button", { name: "More actions" })).toBeVisible();
  await waitUntilSettled(page);
  const actions = group.getByRole("button");
  expect(await actions.count()).toBeGreaterThan(1);
  let previousRight: number | undefined;
  for (const action of await actions.all()) {
    await expectCompactTarget(action);
    const box = await boxOf(action);
    if (previousRight !== undefined) expect(box.x - previousRight).toBeCloseTo(8);
    previousRight = box.x + box.width;
  }
});

// Paper is running and has a mounted volume. The first server alphabetically is stopped.
const paperPath = async (page: Page) => {
  const { orgPath, projectPath } = await seededPlaces(page);
  const answer = await page.request.get(`/v1/projects/${projectPath.split("/").at(-1)}/units`);
  const { units } = (await answer.json()) as {
    readonly units: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  };
  const paper = units.find((unit) => unit.name === "paper");
  if (paper === undefined) throw new Error("Missing seeded paper server");
  return `${orgPath}/servers/${paper.id}`;
};

test("pending settings keep one review row and stable server controls @mobile", async ({
  page,
}) => {
  const serverPath = await paperPath(page);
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
  await page.route("**/v1/units/*", async (route) => {
    const response = await route.fetch();
    const data = (await response.json()) as { unit: { config: Record<string, unknown> } };
    Object.assign(data.unit.config, {
      pendingRestart: count > 0,
      pendingRestartReasons: reasons.slice(0, count),
    });
    await route.fulfill({ response, json: data });
  });
  let controls: Awaited<ReturnType<typeof boxOf>>[] | undefined;
  let top: number | undefined;
  for (count of [0, 1, reasons.length]) {
    await page.goto(serverPath);
    await expect(usage).toBeVisible();
    await waitUntilSettled(page);
    const positions = await Promise.all((await actions.getByRole("button").all()).map(boxOf));
    expect(positions.length).toBeGreaterThan(1);
    controls ??= positions;
    expect(positions).toEqual(controls);
    const y = (await boxOf(usage)).y;
    if (count === 0) {
      await expect(review).toHaveCount(0);
      if (mobile) top = y;
      continue;
    }
    top ??= y;
    expect(y).toBe(top);
    await expect(review).toBeInViewport({ ratio: 1 });
    const row = await boxOf(review);
    expect(row.height).toBe(mobile ? 44 : 42);
    if (mobile) expect(row.y + row.height).toBeCloseTo((await boxOf(actions)).y);
    else {
      const tabs = await boxOf(page.locator('main [data-slot="page-tabs"]'));
      expect(row.y - tabs.y - tabs.height).toBeCloseTo(16);
      expect(y - row.y - row.height).toBeCloseTo(16);
    }
    await assertCleanLayout(page, "pending restart");
    await review.click();
    const dialog = page.getByRole(mobile ? "dialog" : "alertdialog");
    const list = dialog.getByRole("list", { name: "Changes on restart" });
    await expect(list.getByRole("listitem")).toHaveCount(count);
    await expect(list.getByRole("listitem").first()).toHaveText("Variables");
    if (count > 1) {
      await expect(list).toContainText("Resource limits");
      await expect(dialog).toContainText("retry the failed limit update");
    }
    if (mobile) await dialog.getByRole("button", { name: "Restart", exact: true }).click();
    await expect(dialog.getByRole("button", { name: "Restart server" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    expect(requests).toBe(0);
  }
});

test("server tabs hold their place and header height @mobile", async ({ page }) => {
  const serverPath = await paperPath(page);
  const compact = isCompactViewport(page);
  const original = page.viewportSize();
  for (const tab of SERVER_TABS) {
    const { headers } = await checkSection(page, `${serverPath}/${tab}`);
    expect.soft(headers, `${tab}: no card header to compare`).not.toHaveLength(0);
  }
  if (compact && original) {
    // Also check real phone width (56 px single-row headers) after desktop touch checks.
    await page.setViewportSize(original);
    for (const tab of ["console", "files", "backups"] as const) {
      await page.goto(`${serverPath}/${tab}`);
      await waitUntilSettled(page);
      const headers = await page
        .locator(
          'main [data-slot="header-bar"], main [data-slot="card-header"]:not(:has([data-slot="card-description"]))',
        )
        .evaluateAll((nodes) =>
          nodes
            .filter((node) => node.getClientRects().length > 0)
            .map((node) => node.getBoundingClientRect().height),
        );
      expect.soft(headers, `phone ${tab}: card headers`).toEqual(headers.map(() => 56));
    }
  }
});

test("project, organisation, node and recipe tabs hold their place too @mobile", async ({
  page,
}) => {
  const { orgPath, projectPath } = await seededPlaces(page);
  const recipesAnswer = await page.request.get("/v1/recipes");
  const { recipes } = (await recipesAnswer.json()) as {
    readonly recipes: ReadonlyArray<{ readonly id: string }>;
  };
  const recipe = recipes[0];
  expect(recipe, "expected a seeded recipe").toBeDefined();
  if (recipe === undefined) return;
  for (const path of [
    ...PROJECT_TABS.map((tab) => `${projectPath}/${tab}`),
    ...ORG_TABS.map((tab) => `${orgPath}/${tab}`),
    ...NODE_TABS.map((tab) => `/node/${tab}`),
    `/node/recipes/${recipe.id}`,
    `/node/recipes/${recipe.id}?tab=yaml`,
  ])
    await checkSection(page, path);
});
