import { expect, type Page } from "@playwright/test";

import { patchJson, type WorkerNode } from "./harness.ts";
import { probeTouch } from "./touch.ts";
import { assertCleanLayout, test, waitUntilSettled } from "./visualHelpers.ts";
import type { Schemas } from "./wire.ts";

const OPEN = "/node?check=unprotected-volumes";

type Volume = Schemas["VolumeList"]["volumes"][number];

const LONG = "a-very-long-volume-name-that-somebody-typed-in-a-hurry-in-2026";

/** Reports `volumes` as left without a backup choice, whatever the node's own check says. */
const reportUnprotected = (page: Page, node: WorkerNode, volumes: ReadonlyArray<Volume>) =>
  patchJson<Schemas["NodeHealthSnapshot"]>(page, "**/api/node/health", ({ report }) => {
    report.checks = report.checks.filter(({ id }) => id !== "unprotected-volumes");
    report.checks.unshift({
      id: "unprotected-volumes",
      status: "report",
      title: `${volumes.length} volumes have no automatic backups`,
      found: "If the disk fails, their data is lost.",
      effect: "Alloco does not back up these volumes on its own.",
      fix: [{ text: "Choose a backup policy for each volume." }],
      ranAt: new Date().toISOString(),
      volumes: volumes.map(({ id, name }) => ({
        id,
        name,
        projectId: node.project,
        projectName: "survival",
        organisationId: node.org,
        servers: [{ id: node.paper, name: "paper" }],
        action: "choose_backup_policy",
      })),
    });
  });

const volumesOf = async (node: WorkerNode) =>
  (await node.call<Schemas["VolumeList"]>("GET", `/api/projects/${node.project}/volumes`)).volumes;

test("chooses a volume's backups from node health @mobile", async ({ page, node }) => {
  const name = `health-${Date.now().toString(36)}`;
  const { id } = await node.call<Volume>("POST", `/api/projects/${node.project}/volumes`, {
    name,
    capBytes: 64 * 1024 * 1024,
  });
  const policy = await node.call<{ id: string }>("POST", `/api/orgs/${node.org}/backup-policies`, {
    name,
    tiers: { daily: 7 },
    destination: { kind: "local" },
  });
  const saved = async () => (await volumesOf(node)).find((volume) => volume.id === id);
  try {
    await node.call("PUT", `/api/volumes/${id}/backup-policy`, {
      backupPolicyId: null,
      includeManagedFiles: true,
      revision: (await saved())?.revision,
    });
    const made = await saved();
    expect(made?.includeManagedFiles).toBe(true);
    await reportUnprotected(page, node, [made!]);
    await page.goto(OPEN);
    const picker = page.getByRole("combobox", { name: `Backup policy for ${name}` });
    await picker.click();
    const sent = page.waitForRequest((request) => request.method() === "PUT");
    await page.getByRole("option", { name, exact: true }).click();
    // Sending the managed files along would ask for a permission that a backup manager lacks.
    expect((await sent).postDataJSON()).not.toHaveProperty("includeManagedFiles");
    await expect.poll(async () => (await saved())?.backupPolicyId).toBe(policy.id);
    await expect(page.getByText("Saved. This list updates within a minute.")).toBeVisible();
    await picker.click();
    await page.getByRole("option", { name: "Backed up elsewhere" }).click();
    await expect.poll(async () => (await saved())?.backupsSkipped).toBe("elsewhere");
    await page.getByRole("link", { name, exact: true }).click();
    await expect(page).toHaveURL(/\/servers\/[^/]+\/volumes$/u);
  } finally {
    await node.call("DELETE", `/api/volumes/${id}`);
    await node.call("DELETE", `/api/backup-policies/${policy.id}`);
  }
});

test("shows a reader of node health links and no choices @mobile", async ({
  page,
  node,
  playwright,
}) => {
  const username = `reader-${Date.now().toString(36)}`;
  const password = "only-reads-the-health";
  const role = await node.call<{ id: string }>("POST", "/api/node/roles", {
    name: username,
    permissions: ["node.read"],
  });
  const person = await node.call<{ id: string }>("POST", "/api/people", { username, password });
  const membership = await node.call<{ id: string }>("POST", "/api/memberships", {
    personId: person.id,
    scope: "node",
    roleId: role.id,
  });
  const api = await playwright.request.newContext({
    baseURL: node.url,
    extraHTTPHeaders: { origin: node.url },
  });
  try {
    expect((await api.post("/api/auth/login", { data: { username, password } })).ok()).toBe(true);
    await page.context().clearCookies();
    await page.context().addCookies((await api.storageState()).cookies);
    await reportUnprotected(page, node, await volumesOf(node));
    await page.goto(OPEN);
    await expect(page.getByRole("link", { name: "world", exact: true })).toBeVisible();
    await waitUntilSettled(page);
    await expect(page.getByRole("combobox")).toHaveCount(0);
  } finally {
    await api.dispose();
    await node.call("DELETE", `/api/memberships/${membership.id}`);
    await node.call("DELETE", `/api/node/roles/${role.id}`);
  }
});

const listOf = async (node: WorkerNode, count: number) => {
  const [first] = await volumesOf(node);
  if (first === undefined) throw new Error("Missing a seeded volume");
  return Array.from({ length: count }, (_, index) => ({
    ...first,
    id: `${first.id.slice(0, -2)}${String(index + 22)}`,
    name: index === 1 ? LONG : `volume-${index + 1}`,
  }));
};

test("goes from a health warning to its section of the settings @mobile @idle", async ({
  page,
}) => {
  await patchJson<Schemas["NodeHealthSnapshot"]>(page, "**/api/node/health", ({ report }) => {
    const [first] = report.checks;
    if (first === undefined) throw new Error("Missing a seeded check");
    report.checks = ["master-key-backup", "offsite-database-backup"].map((id) => ({
      ...first,
      id,
      status: "report",
      title: id,
    }));
  });
  for (const [id, section] of [
    ["master-key-backup", "Master key"],
    ["offsite-database-backup", "Off-site copies"],
  ] as const) {
    await page.goto(`/node?check=${id}`);
    await page.getByRole("link", { name: section, exact: true }).click();
    await waitUntilSettled(page);
    await expect(page.getByRole("heading", { name: section, exact: true })).toBeInViewport();
  }
});

/** The system settings at the master key, with "Starts" above it only once `access` is given. */
const openMasterKey = async (page: Page) => {
  const access = Promise.withResolvers<void>();
  await page.route("**/api/checks", async (route) => {
    if (route.request().postData()?.includes("node.settings.update") === true) await access.promise;
    await route.continue();
  });
  await page.goto("/node/system?section=master-key");
  const heading = page.getByRole("heading", { name: "Master key", exact: true });
  await waitUntilSettled(page);
  await expect(heading).toBeInViewport();
  const loadStarts = async () => {
    access.resolve();
    await expect(page.getByRole("heading", { name: "Starts", exact: true })).toBeAttached();
    await waitUntilSettled(page);
  };
  return { heading, loadStarts };
};

test("keeps a section in view while the page above it still loads @mobile @firefox", async ({
  page,
}) => {
  const { heading, loadStarts } = await openMasterKey(page);
  await loadStarts();
  await expect(heading).toBeInViewport();
});

test("lets go of a section once the focus is elsewhere @mobile @firefox", async ({ page }) => {
  const { loadStarts } = await openMasterKey(page);
  const elsewhere = page.getByRole("button", { name: "Check for updates" });
  await elsewhere.focus();
  await expect(elsewhere).toBeInViewport();
  await loadStarts();
  await expect(elsewhere).toBeInViewport();
});

for (const count of [1, 5, 30])
  test(`fits ${count} volumes without backups @mobile @touch @idle`, async ({ page, node }) => {
    const volumes = await listOf(node, count);
    await reportUnprotected(page, node, volumes);
    await patchJson<Schemas["VolumeList"]>(page, "**/api/projects/*/volumes", (data) => {
      data.volumes = volumes;
    });
    const { cursor } = await node.call<{ cursor: string }>("GET", "/api/node/health");
    await page.route("**/api/checks", async (route) => {
      const { checks } = route.request().postDataJSON() as { checks: ReadonlyArray<unknown> };
      const allow = { status: "allow", reason: null, missing: [], extendUrl: null };
      await route.fulfill({ json: { cursor, decisions: checks.map(() => allow) } });
    });
    await page.goto(OPEN);
    const list = page.getByRole("list", { name: "Volumes", exact: true });
    await expect(list.getByRole("combobox")).toHaveCount(Math.min(count, 5));
    if (count > 5) {
      await page.getByRole("button", { name: `Show ${count - 5} more` }).click();
      await expect(
        page.getByRole("list", { name: "More volumes" }).getByRole("combobox"),
      ).toHaveCount(count - 5);
    }
    await waitUntilSettled(page);
    await assertCleanLayout(page, `node health with ${count} volumes`);
    if ((page.viewportSize()?.width ?? 0) < 600)
      expect((await probeTouch(page)).misses).toEqual([]);
  });

test("opens one check at a time with the keyboard, and keeps it in the address @mobile @idle", async ({
  page,
}) => {
  await patchJson<Schemas["NodeHealthSnapshot"]>(page, "**/api/node/health", ({ report }) => {
    const [first] = report.checks;
    if (first === undefined) throw new Error("Missing a seeded check");
    const problem = (id: string, status: "degraded" | "report", title: string) => ({
      ...first,
      id,
      status,
      title,
      found: `${title}, in short`,
      fix: [{ text: `What to do about ${id}` }],
    });
    report.checks = [
      problem("late", "degraded", "Backups are late"),
      problem("network", "degraded", "Networks overlap"),
      problem("disk", "report", "Disk is getting full"),
      { ...first, id: "fine", status: "pass" },
    ];
  });
  await page.goto("/node");
  await expect(page.getByRole("heading", { name: "2 things to fix" })).toBeVisible();
  const row = (name: string) => page.getByRole("button", { name, exact: true });
  const late = row("Backups are late Backups are late, in short");
  const network = row("Networks overlap Networks overlap, in short");
  const disk = row("Disk is getting full Disk is getting full, in short");
  await expect(page.getByRole("list", { name: "Fix these" }).getByRole("listitem")).toHaveCount(2);
  await expect(
    page.getByRole("list", { name: /^Good to know/u }).getByRole("listitem"),
  ).toHaveCount(1);
  await expect(late).toHaveAttribute("aria-expanded", "true");

  await late.focus();
  // The first stop is the time of the check, inside the open row.
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await expect(network).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(network).toHaveAttribute("aria-expanded", "true");
  await expect(late).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByText("What to do about network")).toBeVisible();
  await expect(page).toHaveURL(/\/node\?check=network$/u);

  await page.reload();
  await expect(network).toHaveAttribute("aria-expanded", "true");
  await network.press("Space");
  await expect(network).toHaveAttribute("aria-expanded", "false");
  await page.reload();
  await expect(disk).toBeVisible();
  await expect(page.locator("main button[aria-expanded=true]")).toHaveCount(0);
});
