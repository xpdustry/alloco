/**
 * The smoke: a handful of flows a person takes every day, against the real node over fakes, at
 * desktop and phone widths. Any console error, page error, failed request or `5xx` fails the flow.
 */
import * as NodeFSP from "node:fs/promises";

import {
  expect,
  test as base,
  type APIRequestContext,
  type BrowserContextOptions,
  type Page,
} from "@playwright/test";

import { nodeOf } from "./nodes.ts";

const ADMIN = { username: "admin", password: "alloco-fake-admin" };

/** Signed out, the identity probe answers `401`: the only refusal a flow expects. */
const expected = (url: string, status: number) => status === 401 && url.endsWith("/v1/me");

/**
 * A refusal or dropped reply a flow provokes on purpose: method, exact path, and HTTP status
 * (`0` for a dropped network reply, matching `ProblemError` status `0`).
 */
interface Refusal {
  readonly method: string;
  readonly path: string;
  readonly status: number;
}

const pathOf = (url: string) => (URL.canParse(url) ? new URL(url).pathname : url);

/** Signed out: what a browser holds before anyone signs in on it. */
const SIGNED_OUT: BrowserContextOptions["storageState"] = { cookies: [], origins: [] };

const test = base.extend<
  { refusals: Array<Refusal>; problems: Array<string> },
  { session: BrowserContextOptions["storageState"] }
>({
  // oxlint-disable-next-line no-empty-pattern -- Playwright reads a fixture's dependencies from this destructuring; it has none.
  baseURL: async ({}, use, testInfo) => use(nodeOf(testInfo.parallelIndex).url),
  // The admin signs in to the worker's node once; each flow's browser starts signed in.
  session: [
    async ({ playwright }, use, workerInfo) => {
      const url = nodeOf(workerInfo.parallelIndex).url;
      const request = await playwright.request.newContext({ baseURL: url });
      const answer = await request.post("/v1/auth/login", {
        data: ADMIN,
        headers: { origin: url },
      });
      expect(answer.ok(), `${answer.status()} ${await answer.text()}`).toBe(true);
      const state = await request.storageState();
      await request.dispose();
      await use(state);
    },
    { scope: "worker" },
  ],
  storageState: async ({ session }, use) => use(session),
  // oxlint-disable-next-line no-empty-pattern -- Playwright reads a fixture's dependencies from this destructuring; it has none.
  refusals: async ({}, use) => use([]),
  problems: [
    async ({ page, refusals }, use) => {
      const problems: Array<string> = [];
      const meant = (method: string, url: string, status: number) =>
        expected(url, status) ||
        refusals.some(
          (refusal) =>
            refusal.method === method && refusal.path === pathOf(url) && refusal.status === status,
        );
      page.on("console", (message) => {
        // Chromium logs every refused or dropped request with its URL, but not its method:
        // the response and requestfailed listeners below hold it to the method too.
        const url = message.location().url;
        if (message.type() !== "error" || expected(url, 401)) return;
        const logged = (refusal: Refusal) =>
          refusal.path === pathOf(url) &&
          (refusal.status === 0
            ? message.text().includes("ERR_FAILED")
            : message.text().includes(`status of ${refusal.status} `));
        if (refusals.some(logged)) return;
        problems.push(`console: ${message.text()} (${url})`);
      });
      page.on("pageerror", (error) => problems.push(`page: ${error.message}`));
      page.on("requestfailed", (request) => {
        // Leaving a page aborts its live stream and any read still out: that is not a failure.
        const reason = request.failure()?.errorText ?? "";
        if (reason.includes("ERR_ABORTED")) return;
        if (reason.includes("ERR_FAILED") && meant(request.method(), request.url(), 0)) return;
        problems.push(`request: ${request.url()} ${reason}`);
      });
      page.on("response", (response) => {
        const method = response.request().method();
        if (response.status() >= 400 && !meant(method, response.url(), response.status())) {
          problems.push(`response: ${response.status()} ${method} ${response.url()}`);
        }
      });
      await use(problems);
      expect(problems).toEqual([]);
    },
    { auto: true },
  ],
});

/** The organisation's home, where a signed-in admin lands. */
const openHome = async (page: Page) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Fake Games" })).toBeVisible();
};

/** From the organisation's home to the seeded game server, the way a person clicks there. */
const openPaper = async (page: Page) => {
  await page.getByRole("link", { name: "survival" }).first().click();
  await expect(page.getByRole("heading", { name: "survival" })).toBeVisible();
  await page.getByRole("link", { name: /paper/u }).first().click();
  await expect(page.getByRole("heading", { name: "paper" })).toBeVisible();
};

/** The seeded file, in the tree or the folder's table: which one shows depends on the width. */
const properties = (page: Page) =>
  page
    .getByRole("treeitem", { name: /server\.properties/u })
    .or(page.getByRole("button", { name: "server.properties", exact: true }))
    .first();

const tab = (page: Page, name: string) => page.getByRole("tab", { name, exact: true }).click();

test("signs in and lands on the organisation's home", { tag: "@mobile" }, async ({ page }) => {
  await page.context().clearCookies();
  await page.goto("/");
  await page.getByLabel("Username").fill(ADMIN.username);
  await page.getByLabel("Password", { exact: true }).fill(ADMIN.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Fake Games" })).toBeVisible();
  await expect(page.getByText("survival").first()).toBeVisible();
});

test(
  "skips to content, focuses each new page's heading, and titles the tab after it",
  { tag: "@mobile" },
  async ({ page }) => {
    await openHome(page);
    await expect(page).toHaveTitle("Home - alloco");
    // A fresh load leaves focus alone, so the first Tab reaches the skip link before anything else.
    await page.reload();
    await expect(page.getByRole("heading", { name: "Fake Games" })).toBeVisible();
    await page.keyboard.press("Tab");
    const skip = page.getByRole("link", { name: "Skip to content" });
    await expect(skip).toBeFocused();
    await expect(skip).toBeInViewport();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("main")).toBeFocused();

    await openPaper(page);
    await expect(page.getByRole("heading", { level: 1, name: "paper" })).toBeFocused();
    await expect(page).toHaveTitle("paper - alloco");
    // Switching tabs keeps the same screen: focus stays on the tab, the title on the server.
    await tab(page, "Console");
    await expect(page).toHaveURL(/\/console$/u);
    await expect(page.getByRole("tab", { name: "Console", exact: true })).toBeFocused();
    await expect(page).toHaveTitle("paper - alloco");
  },
);

test("saves a server's mount directly and restarts it to apply", async ({ page }) => {
  await openHome(page);
  await openPaper(page);
  await tab(page, "Volumes");
  const needed = page.getByRole("main").getByText("Restart needed").first();
  const readOnly = page.getByRole("list", { name: "Volumes" }).getByText("Read-only");
  const flip = async (item: string, save: string) => {
    await page.getByRole("button", { name: "Actions for world" }).click();
    await page.getByRole("menuitem", { name: item }).click();
    const dialog = page.getByRole("dialog", { name: /^Make world/u });
    await dialog.getByRole("button", { name: save, exact: true }).click();
    await expect(dialog).toBeHidden();
  };
  // Saved, not applied: paper keeps its running container until it restarts.
  await flip("Make read-only…", "Save");
  await expect(readOnly).toBeVisible();
  await expect(needed).toBeVisible();
  await page.getByRole("button", { name: "Restart", exact: true }).click();
  await expect(needed).toBeHidden({ timeout: 20_000 });
  // Save & restart puts it back in one go, leaving nothing to restart.
  await flip("Make writable…", "Save & restart");
  await expect(readOnly).toBeHidden();
  await expect(needed).toBeHidden({ timeout: 20_000 });
});

test(
  "includes a volume's managed files in its backups only once confirmed",
  { tag: "@mobile" },
  async ({ page }) => {
    await openHome(page);
    await openPaper(page);
    await tab(page, "Volumes");
    const badge = page.getByRole("list", { name: "Volumes" }).getByText("Managed files in backups");
    const setting = async () => {
      await page.getByRole("button", { name: "Actions for world" }).click();
      await page.getByRole("menuitem", { name: /^Include managed files in backups/u }).click();
    };
    const confirm = page.getByRole("alertdialog", { name: "Include managed files in backups?" });
    await expect(page.getByRole("button", { name: "Actions for world" })).toBeVisible();
    // Each width runs on the same node: start from off, which asks nothing.
    if (await badge.isVisible()) {
      await setting();
      await expect(badge).toBeHidden();
    }
    await setting();
    await expect(confirm).toContainText("Anyone who can download");
    await confirm.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(badge).toBeHidden();
    await setting();
    await confirm.getByRole("button", { name: "Include managed files", exact: true }).click();
    await expect(badge).toBeVisible();
    const marked = page.getByRole("cell", { name: /Managed files/u });
    const listed = page
      .getByText("No backups yet")
      .or(page.getByRole("button", { name: "Backup actions", exact: true }).first());
    await tab(page, "Backups");
    await expect(listed).toBeVisible();
    const before = await marked.count();
    await page.getByRole("button", { name: "Back up now", exact: true }).click();
    await expect(marked).toHaveCount(before + 1, { timeout: 20_000 });
    // Turning it off asks nothing and leaves the backups it took marked.
    await tab(page, "Volumes");
    await setting();
    await expect(confirm).toBeHidden();
    await expect(badge).toBeHidden();
    await tab(page, "Backups");
    await expect(marked).toHaveCount(before + 1);
  },
);

test(
  "stops and starts a server and sees its live state change",
  { tag: "@mobile" },
  async ({ page }) => {
    await openHome(page);
    await openPaper(page);
    const state = page
      .getByRole("main")
      .getByText(/^(Running|Stopped|Starting|Stopping)$/u)
      .first();
    await expect(state).toHaveText("Running");
    await page.getByRole("button", { name: "Stop", exact: true }).click();
    await expect(state).toHaveText("Stopped", { timeout: 20_000 });
    await page.getByRole("button", { name: "Start", exact: true }).click();
    await expect(state).toHaveText("Running", { timeout: 20_000 });
  },
);

test("opens the console and sends it a command", { tag: "@mobile" }, async ({ page }) => {
  await openHome(page);
  await openPaper(page);
  await tab(page, "Console");
  const command = page.getByLabel("Command");
  await expect(command).toBeEnabled({ timeout: 20_000 });
  await command.fill("say hello from the smoke");
  await command.press("Enter");
  await expect(command).toHaveValue("");
});

test("opens a file, edits it and saves it", { tag: "@mobile" }, async ({ page }) => {
  await openHome(page);
  await openPaper(page);
  await tab(page, "Files");
  await properties(page).click();
  const editor = page.getByRole("textbox").filter({ hasText: "motd=" }).first();
  await expect(editor).toBeVisible();
  const line = `smoke=${Date.now()}`;
  await editor.click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type(`\n${line}`);
  const unsaved = page.getByText("Unsaved changes");
  await expect(unsaved).toBeVisible();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  // Save is disabled while it writes too: the write has landed once nothing is unsaved.
  await expect(unsaved).toBeHidden();
  await expect(page.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
  // Read back from the node, not from the editor's own state: `?file=` reopens the file on reload.
  await page.reload();
  await expect(page.getByText(line)).toBeVisible();
});

/**
 * The second caller of the flows below: another person, an agent token or the server itself,
 * acting on the same thing while the person in the browser works on it.
 */
const other = async (request: APIRequestContext) => {
  const origin = { origin: nodeOf(test.info().parallelIndex).url };
  const ok = async <T>(response: Promise<import("@playwright/test").APIResponse>): Promise<T> => {
    const answer = await response;
    expect(answer.ok(), `${answer.status()} ${answer.url()} ${await answer.text()}`).toBe(true);
    const type = answer.headers()["content-type"] ?? "";
    return (type.includes("json") ? await answer.json() : await answer.text()) as T;
  };
  await ok(request.post("/v1/auth/login", { data: ADMIN, headers: origin }));
  const orgs = await ok<{ organisations: Array<{ id: string; name: string }> }>(
    request.get("/v1/orgs"),
  );
  const org = orgs.organisations.find((each) => each.name === "Fake Games")?.id ?? "";
  const projects = await ok<{ projects: Array<{ id: string; name: string }> }>(
    request.get(`/v1/orgs/${org}/projects`),
  );
  const project = projects.projects.find((each) => each.name === "survival")?.id ?? "";
  const units = await ok<{ units: Array<{ id: string; name: string }> }>(
    request.get(`/v1/projects/${project}/units`),
  );
  const paper = units.units.find((each) => each.name === "paper")?.id ?? "";
  const wait = async (operationId: string) => {
    await expect
      .poll(
        async () =>
          (await ok<{ operation: { state: string } }>(request.get(`/v1/operations/${operationId}`)))
            .operation.state,
        { timeout: 20_000 },
      )
      .toBe("done");
  };
  const content = (path: string) =>
    `/v1/units/${paper}/files/content?path=${encodeURIComponent(path)}`;
  return {
    org,
    project,
    paper,
    /** Any other request, as the node's API takes it. */
    call: <T>(method: string, path: string, data?: unknown) =>
      ok<T>(
        request.fetch(path, { method, headers: origin, ...(data === undefined ? {} : { data }) }),
      ),
    /** A request that may be refused, answering only its HTTP status. */
    status: async (method: string, path: string) =>
      (await request.fetch(path, { method, headers: origin })).status(),
    read: (path: string) => ok<string>(request.get(content(path))),
    write: (path: string, data: string | Buffer) =>
      ok(
        request.put(content(path), {
          data,
          headers: { ...origin, "content-type": "application/octet-stream", "if-match": "*" },
        }),
      ),
    remove: async (path: string) =>
      wait(
        (
          await ok<{ operationId: string }>(
            request.post(`/v1/units/${paper}/files/delete`, { data: { path }, headers: origin }),
          )
        ).operationId,
      ),
    /** Uploads `data` in the chunks the node asks for, as large as the editor would refuse. */
    upload: async (path: string, data: Buffer) => {
      const made = await ok<{ id: string; chunkBytes: number }>(
        request.post(`/v1/units/${paper}/uploads`, {
          data: { path, totalBytes: data.length, ifMatch: null },
          headers: origin,
        }),
      );
      for (let offset = 0; offset < data.length; offset += made.chunkBytes) {
        await ok(
          request.put(`/v1/uploads/${made.id}/chunks?offset=${offset}`, {
            data: data.subarray(offset, offset + made.chunkBytes),
            headers: { ...origin, "content-type": "application/octet-stream" },
          }),
        );
      }
      const landing = await ok<{ operationId: string }>(
        request.post(`/v1/uploads/${made.id}/complete`, { headers: origin }),
      );
      await wait(landing.operationId);
    },
    unit: async () =>
      (
        await ok<{
          unit: {
            revision: number;
            observedState: string;
            limits: { cpuMillis: number; memoryMiB: number; pidsLimit: number };
          };
        }>(request.get(`/v1/units/${paper}`))
      ).unit,
    patch: (data: unknown) => ok(request.patch(`/v1/units/${paper}`, { data, headers: origin })),
    power: (verb: "start" | "stop") =>
      ok(request.post(`/v1/units/${paper}/actions/${verb}`, { headers: origin })),
    wait,
  };
};

test("asks before an upload replaces a file that appeared after the folder was listed", async ({
  page,
  request,
  refusals,
}) => {
  const node = await other(request);
  const name = `appeared-${Date.now()}.txt`;
  refusals.push({ method: "POST", path: `/v1/units/${node.paper}/uploads`, status: 409 });
  await openHome(page);
  await page.goto(`/o/${node.org}/servers/${node.paper}/files?path=%2Fdata`);
  await expect(page.getByRole("button", { name: "server.properties", exact: true })).toBeVisible();
  // Someone else writes the same name after the folder was listed here.
  await node.write(`/data/${name}`, "theirs");
  await page
    .locator("input[type=file]")
    .setInputFiles({ name, mimeType: "text/plain", buffer: Buffer.from("mine") });
  const replace = page.getByRole("alertdialog", { name: `Replace ${name}?` });
  await expect(replace).toBeVisible();
  expect(await node.read(`/data/${name}`)).toBe("theirs");
  await replace.getByRole("button", { name: "Replace", exact: true }).click();
  await expect(page.getByText("File uploaded")).toBeVisible();
  expect(await node.read(`/data/${name}`)).toBe("mine");
  await node.remove(`/data/${name}`);
});

test("asks before an extraction replaces what is already in the folder", async ({
  page,
  request,
}) => {
  const node = await other(request);
  const name = `smoke-${Date.now()}.tar`;
  await node.write(`/data/${name}`, "an archive");
  try {
    await openHome(page);
    await page.goto(`/o/${node.org}/servers/${node.paper}/files?path=%2Fdata`);
    await page.getByRole("button", { name: `Actions for ${name}` }).click();
    await page.getByRole("menuitem", { name: "Extract here", exact: true }).click();
    // The node found an entry of the archive already there: nothing lands until the person says.
    const replace = page.getByRole("alertdialog", {
      name: "Replace 1 item with archive contents?",
    });
    await expect(replace).toBeVisible();
    await replace.getByRole("button", { name: "Replace and extract", exact: true }).click();
    await expect(replace).toBeHidden();
    await expect(page.getByText("Archive extracted")).toBeVisible();
  } finally {
    await node.remove(`/data/${name}`);
  }
});

test("streams a file too large for the editor to disk", async ({ page, request }) => {
  const node = await other(request);
  const name = `world-${Date.now()}.mca`;
  const bytes = 9 * 1024 * 1024;
  await node.upload(`/data/${name}`, Buffer.alloc(bytes, 7));
  try {
    await openHome(page);
    await page.goto(`/o/${node.org}/servers/${node.paper}/files?path=%2Fdata`);
    await page.getByRole("button", { name: `Actions for ${name}` }).click();
    const downloading = page.waitForEvent("download");
    await page.getByRole("menuitem", { name: "Download", exact: true }).click();
    const download = await downloading;
    expect(download.suggestedFilename()).toBe(name);
    expect((await NodeFSP.stat(await download.path())).size).toBe(bytes);
  } finally {
    await node.remove(`/data/${name}`);
  }
});

test("follows long archive changes to their end, and says why a broken one failed", async ({
  page,
  request,
}) => {
  const node = await other(request);
  const stamp = Date.now();
  const slow = `pack-${stamp}.slow.tar`;
  const broken = `pack-${stamp}.broken.tar.gz`;
  await node.write(`/data/${slow}`, "an archive");
  await node.write(`/data/${broken}`, "not gzip");
  try {
    await openHome(page);
    await page.goto(`/o/${node.org}/servers/${node.paper}/files?path=%2Fdata`);
    const extract = async (name: string) => {
      await page.getByRole("button", { name: `Actions for ${name}` }).click();
      await page.getByRole("menuitem", { name: "Extract here", exact: true }).click();
    };
    await extract(slow);
    await expect(page.getByRole("status").filter({ hasText: "Extracting…" })).toBeVisible();
    await expect(page.getByText("Archive extracted")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole("status").filter({ hasText: "Extracting…" })).toBeHidden();
    // Compressing holds its dialog open, impossible to dismiss, until the archive exists.
    await page.getByRole("button", { name: `Actions for ${slow}` }).click();
    await page.getByRole("menuitem", { name: "Compress…", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: `Compress ${slow}` });
    await dialog.getByRole("button", { name: /Compress|Create/u }).click();
    await expect(dialog.getByRole("button", { name: "Cancel" })).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeVisible();
    await expect(page.getByText("Archive created")).toBeVisible({ timeout: 20_000 });
    await expect(dialog).toBeHidden();
    await extract(broken);
    const notifications = page.getByRole("region", { name: "Notifications" });
    await expect(notifications.getByText("The file operation failed.")).toBeVisible();
    await expect(notifications.getByText("unexpected end of file")).toBeVisible();
  } finally {
    await node.remove(`/data/${slow}`);
    await node.remove(`/data/${slow}.tar.gz`);
    await node.remove(`/data/${broken}`);
  }
});

test("never saves a rename over one made meanwhile, and keeps theirs", async ({
  page,
  request,
}) => {
  const node = await other(request);
  const orgUrl = `/v1/orgs/${node.org}`;
  type Org = { organisation: { name: string; revision: number } };
  const read = async () => (await node.call<Org>("GET", orgUrl)).organisation;
  const before = await read();
  try {
    await openHome(page);
    await page.goto(`/o/${node.org}/settings`);
    const name = page.getByLabel("Name", { exact: true });
    await expect(name).toHaveValue(before.name);
    await name.fill("Mine Games");
    // Someone else renames it while this page shows the name read before.
    await node.call("PATCH", orgUrl, { name: "Their Games", revision: before.revision });
    await expect(page.getByText("This changed while you were editing")).toBeVisible();
    await expect(page.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
    await page.getByRole("button", { name: "Reload", exact: true }).click();
    await expect(name).toHaveValue("Their Games");
    expect((await read()).name).toBe("Their Games");
  } finally {
    const now = await read();
    await node.call("PATCH", orgUrl, { name: before.name, revision: now.revision });
  }
});

test(
  "keeps unsaved text when the file on disk turns into bytes the editor cannot show",
  { tag: "@mobile" },
  async ({ page, request, refusals }) => {
    const node = await other(request);
    const original = await node.read("/data/server.properties");
    refusals.push({ method: "PUT", path: `/v1/units/${node.paper}/files/content`, status: 409 });
    try {
      await openHome(page);
      await openPaper(page);
      await tab(page, "Files");
      await properties(page).click();
      const editor = page.getByRole("textbox").filter({ hasText: "motd=" }).first();
      await expect(editor).toBeVisible();
      await editor.click();
      await page.keyboard.press("ControlOrMeta+End");
      await page.keyboard.type("\nkept=yes");
      await expect(page.getByText("Unsaved changes")).toBeVisible();
      // The server rewrites it as binary meanwhile: the save is refused, the text stays.
      await node.write("/data/server.properties", Buffer.from([0x00, 0xff, 0x03]));
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await expect(page.getByText("Save your edits as a new file or copy the text")).toBeVisible();
      await expect(page.getByText("kept=yes")).toBeVisible();
      await expect(page.getByText("Unsaved changes")).toBeVisible();
      // Overwriting is a deliberate click, and replaces only the bytes that read found.
      await page.getByRole("button", { name: "Overwrite", exact: true }).click();
      await expect(page.getByText("Unsaved changes")).toBeHidden();
      expect(await node.read("/data/server.properties")).toContain("kept=yes");
    } finally {
      await node.write("/data/server.properties", original);
    }
  },
);

test("saves a stale resources edit without reverting what someone else saved meanwhile", async ({
  page,
  request,
  refusals,
}) => {
  const node = await other(request);
  const before = await node.unit();
  refusals.push({ method: "PATCH", path: `/v1/units/${node.paper}`, status: 409 });
  try {
    await openHome(page);
    await page.goto(`/o/${node.org}/servers/${node.paper}/settings`);
    await page.getByRole("button", { name: "Edit", exact: true }).first().click();
    const dialog = page.getByRole("dialog", { name: "Edit resources" });
    const processes = dialog.getByRole("spinbutton", { name: "Processes", exact: true });
    await expect(processes).toHaveValue(String(before.limits.pidsLimit));
    await dialog.getByRole("slider").first().press("ArrowRight");
    // Someone else raises the process limit while this dialog is open.
    const theirs = before.limits.pidsLimit + 11;
    await node.patch({
      revision: before.revision,
      limits: { ...before.limits, pidsLimit: theirs },
    });
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    // Refused, then shown again over their change: nothing is sent until Save again.
    await expect(dialog.getByText("changed while you were editing")).toBeVisible();
    await expect(processes).toHaveValue(String(theirs));
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await expect(dialog).toBeHidden();
    const after = await node.unit();
    expect(after.limits.pidsLimit).toBe(theirs);
    expect(after.limits.cpuMillis).not.toBe(before.limits.cpuMillis);
  } finally {
    const now = await node.unit();
    await node.patch({ revision: now.revision, limits: before.limits });
  }
});

test("shows a state change that happened between the server's read and its stream", async ({
  page,
  request,
}) => {
  const node = await other(request);
  await node.power("stop");
  await expect.poll(async () => (await node.unit()).observedState).toBe("stopped");
  await openHome(page);
  // The organisation's read, which the live stream starts after, is held back.
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(`**/v1/orgs/${node.org}`, async (route) => {
    await held;
    await route.continue();
  });
  try {
    await page.goto(`/o/${node.org}/servers/${node.paper}`);
    const state = page
      .getByRole("main")
      .getByText(/^(Running|Stopped|Starting|Stopping)$/u)
      .first();
    await expect(state).toHaveText("Stopped");
    // It starts after the server was read here and before the stream opens.
    await node.power("start");
    await expect.poll(async () => (await node.unit()).observedState).toBe("running");
  } finally {
    release();
  }
  const state = page
    .getByRole("main")
    .getByText(/^(Running|Stopped|Starting|Stopping)$/u)
    .first();
  await expect(state).toHaveText("Running", { timeout: 20_000 });
});

test("saves a variable once however often Save is pressed, never over a change made meanwhile", async ({
  page,
  request,
  refusals,
}) => {
  const node = await other(request);
  const vars = `/v1/units/${node.paper}/variables`;
  const key = `SMOKE_${Date.now()}`;
  type Listed = { variables: Array<{ key: string; value: string | null; revision: number }> };
  const read = async () =>
    (await node.call<Listed>("GET", vars)).variables.find((v) => v.key === key);
  const set = (value: string, revision: number | null) =>
    node.call("POST", vars, { edits: [{ op: "set", key, kind: "value", value, revision }] });
  await set("original", null);
  refusals.push({ method: "POST", path: vars, status: 409 });
  // The first save is held until both clicks landed, so the second cannot slip in after it.
  let posts = 0;
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(`**${vars}`, async (route) => {
    if (route.request().method() === "POST" && ++posts === 1) await held;
    await route.continue();
  });
  try {
    await openHome(page);
    await page.goto(`/o/${node.org}/servers/${node.paper}/variables`);
    await page.getByRole("button", { name: `Actions for ${key}` }).click();
    await page.getByRole("menuitem", { name: "Edit…", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: `Edit ${key}` });
    await dialog.getByLabel("Value", { exact: true }).fill("mine");
    // Someone else changes it while this dialog is open.
    await set("theirs", (await read())?.revision ?? null);
    await dialog.getByRole("button", { name: "Save", exact: true }).dblclick();
    release();
    await expect(dialog.getByText(`${key} changed`)).toBeVisible();
    await expect(dialog.getByText(/^Current value: theirs\./u)).toBeVisible();
    expect(posts).toBe(1);
    expect((await read())?.value).toBe("theirs");
    // Saving again is the person's decision, made with theirs on screen.
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await expect(dialog).toBeHidden();
    expect((await read())?.value).toBe("mine");
  } finally {
    release();
    const now = await read();
    if (now !== undefined) {
      await node.call("POST", vars, { edits: [{ op: "remove", key, revision: now.revision }] });
    }
  }
});

test("never saves a budget draft over a change made since it began", async ({ page, request }) => {
  const node = await other(request);
  type Org = { revision: number; budget: Record<string, number | null> };
  const org = async () =>
    (await node.call<{ organisation: Org }>("GET", `/v1/orgs/${node.org}`)).organisation;
  const before = await org();
  const disk = (before.budget["diskMiB"] ?? 65_536) - 1024;
  try {
    await openHome(page);
    await page.goto(`/o/${node.org}/budget`);
    await page.getByRole("button", { name: "Edit budget", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Edit budget" });
    const cpu = dialog.getByRole("spinbutton", { name: "CPU" });
    await cpu.fill("7");
    await cpu.press("Tab");
    // Someone else lowers the disk budget after this draft began.
    await node.call("PUT", `/v1/orgs/${node.org}/budget`, {
      ...before.budget,
      diskMiB: disk,
      revision: before.revision,
    });
    await expect(dialog.getByText("This changed while you were editing")).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Save budget" })).toBeDisabled();
    // Their change shows once the person reloads it, and theirs stays when the draft saves.
    await dialog.getByRole("button", { name: "Reload", exact: true }).click();
    await cpu.fill("7");
    await cpu.press("Tab");
    await dialog.getByRole("button", { name: "Save budget", exact: true }).click();
    await expect(dialog).toBeHidden();
    const after = await org();
    expect(after.budget["cpuMillis"]).toBe(7000);
    expect(after.budget["diskMiB"]).toBe(disk);
  } finally {
    const now = await org();
    await node.call("PUT", `/v1/orgs/${node.org}/budget`, {
      ...before.budget,
      revision: now.revision,
    });
  }
});

test(
  "keeps the page and its unsaved text while the node does not answer, and says so",
  { tag: "@mobile" },
  async ({ page, request, refusals }) => {
    const node = await other(request);
    for (const path of ["/v1/me", "/v1/events", `/v1/orgs/${node.org}`]) {
      refusals.push({ method: "GET", path, status: 503 });
    }
    await openHome(page);
    await openPaper(page);
    await tab(page, "Files");
    await properties(page).click();
    const editor = page.getByRole("textbox").filter({ hasText: "motd=" }).first();
    await editor.click();
    await page.keyboard.press("ControlOrMeta+End");
    await page.keyboard.type("\nunsaved=kept");
    await expect(page.getByText("Unsaved changes")).toBeVisible();
    // The node behind its gateway restarts: who is signed in, the organisation and its streams
    // answer 503 until it is back.
    const down = (route: import("@playwright/test").Route) =>
      route.fulfill({ status: 503, contentType: "application/problem+json", body: "{}" });
    await page.route("**/v1/me", down);
    await page.route("**/v1/events?**", down);
    await page.route(`**/v1/orgs/${node.org}`, down);
    // Back online, the streams open again: into the outage.
    await page.evaluate(() => globalThis.dispatchEvent(new Event("online")));
    const notice = page.getByRole("status").filter({ hasText: /^Reconnecting$/u });
    await expect(notice).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText("unsaved=kept")).toBeVisible();
    await expect(page.getByText("Unsaved changes")).toBeVisible();
    await page.unrouteAll({ behavior: "wait" });
    await expect(notice).toBeHidden({ timeout: 30_000 });
    await expect(page.getByText("unsaved=kept")).toBeVisible();
  },
);

/** A game whose install always fails, so its setup waits on someone's decision. */
const failing = (slug: string) =>
  [
    `slug: ${slug}`,
    "name: Smoke Failure",
    "runtime:",
    "  image: registry.example/paper@sha256:fake",
    "  user: { uid: 1000, gid: 1000 }",
    '  cmd: ["java", "-jar", "paper.jar"]',
    "  workingDir: /data",
    "volumes:",
    "  - name: data",
    "    target: /data",
    "install:",
    "  - name: Intentional failure",
    '    shell: { script: "exit 3" }',
  ].join("\n");

test("drops an abandoned setup's warning, and leaves a server once it is deleted", async ({
  page,
  request,
}) => {
  const node = await other(request);
  const slug = `smoke-setup-${Date.now()}`;
  const recipe = await node.call<{ id: string; latestRevision: { id: string } }>(
    "POST",
    "/v1/recipes",
    { slug, name: "Smoke Failure", yaml: failing(slug) },
  );
  const created = await node.call<{ unit: { id: string } }>(
    "POST",
    `/v1/projects/${node.project}/units`,
    {
      name: slug,
      kind: "game",
      recipeRevisionId: recipe.latestRevision.id,
      start: true,
      mounts: [{ target: "/data", create: { name: `${slug}_data`, capBytes: 1024 ** 3 } }],
    },
  );
  const unit = created.unit.id;
  const setup = async () =>
    (await node.call<{ unit: { setup: { state: string } | null } }>("GET", `/v1/units/${unit}`))
      .unit.setup?.state;
  try {
    await expect.poll(setup, { timeout: 20_000 }).toBe("needs_attention");
    await openHome(page);
    await page.goto(`/o/${node.org}/servers/${unit}`);
    const attention = page.getByText("Setup needs attention", { exact: true }).first();
    await expect(attention).toBeVisible();
    await page.getByRole("button", { name: "Resolve", exact: true }).click();
    const info = page.getByRole("dialog", { name: "Setup" });
    await info.getByRole("button", { name: "Abandon", exact: true }).click();
    const confirm = page.getByRole("alertdialog", { name: "Abandon operation?" });
    await confirm.getByRole("button", { name: "Abandon", exact: true }).click();
    await expect(confirm).toBeHidden();
    await info.getByRole("button", { name: "Close" }).first().click();
    // The server's own read is refreshed with the operation's: no reload needed.
    await expect(attention).toBeHidden();
    await page.goto(`/o/${node.org}/servers/${unit}/settings`);
    await page.getByRole("button", { name: "Delete server" }).first().click();
    const removal = page.getByRole("alertdialog", { name: `Delete ${slug}?` });
    const go = removal.getByRole("button", { name: `Delete ${slug}`, exact: true });
    await expect(go).toBeDisabled();
    await removal.getByRole("textbox", { name: `Type ${slug} to confirm` }).fill(slug);
    await go.click();
    // Straight to its project, never through a page for a server that is gone.
    await expect(page).toHaveURL(new RegExp(`/o/${node.org}/projects/${node.project}`, "u"));
    await expect(page.getByRole("heading", { name: "survival" })).toBeVisible();
  } finally {
    await request.delete(`/v1/units/${unit}`, { headers: { origin: new URL(page.url()).origin } });
    await request.delete(`/v1/recipes/${recipe.id}`, {
      headers: { origin: new URL(page.url()).origin },
    });
  }
});

test("shows a manual backup that committed even when its HTTP reply is lost", async ({
  page,
  request,
  refusals,
}) => {
  const node = await other(request);
  const volumes = await node.call<{ volumes: Array<{ id: string; name: string }> }>(
    "GET",
    `/v1/projects/${node.project}/volumes`,
  );
  const world = volumes.volumes.find((volume) => volume.name === "world")?.id ?? "";
  expect(world).not.toBe("");
  type Listed = { backups: Array<{ id: string; state: string; volume: { id: string } }> };
  const backupsOf = async () =>
    (await node.call<Listed>("GET", `/v1/projects/${node.project}/backups`)).backups.filter(
      (backup) => backup.volume.id === world,
    );
  // Wait out any backup still running from an earlier flow so the volume lock is free.
  await expect
    .poll(async () => (await backupsOf()).every((backup) => backup.state !== "running"), {
      timeout: 20_000,
    })
    .toBe(true);
  const before = await backupsOf();
  const beforeIds = new Set(before.map((backup) => backup.id));
  const backupPath = `/v1/volumes/${world}/backups`;
  refusals.push({ method: "POST", path: backupPath, status: 0 });
  let posts = 0;
  let committedStatus = 0;
  await page.route(`**${backupPath}`, async (route) => {
    if (route.request().method() !== "POST") {
      await route.continue();
      return;
    }
    posts += 1;
    // Forward to the real node so the backup commits, then drop the HTTP reply back to the browser.
    const answer = await route.fetch();
    committedStatus = answer.status();
    await route.abort("failed");
  });
  try {
    await openHome(page);
    await openPaper(page);
    await tab(page, "Backups");
    const backUp = page.getByRole("button", { name: "Back up now", exact: true });
    const rows = page.getByRole("button", { name: "Backup actions", exact: true });
    await expect(backUp).toBeVisible();
    if (before.length === 0) await expect(page.getByText("No backups yet")).toBeVisible();
    else await expect(rows).toHaveCount(before.length);
    // The organisation's policies stay in its settings, out of a server's way.
    await expect(page.getByText("Backup policies")).toHaveCount(0);
    await backUp.click();
    // The dropped reply surfaces cleanly without duplicate-submitting or wedging the button.
    await expect(page.getByRole("alert").getByText("Unable to reach the node.")).toBeVisible();
    await expect(backUp).toBeEnabled();
    expect(committedStatus).toBe(202);
    expect(posts).toBe(1);
    // Live SSE reconciles the committed backup onto the page without another submission.
    await expect(rows).toHaveCount(before.length + 1, { timeout: 20_000 });
    expect(posts).toBe(1);
    await expect
      .poll(
        async () => {
          const added = (await backupsOf()).filter((backup) => !beforeIds.has(backup.id));
          return added.length === 1 ? added[0]?.state : `count:${added.length}`;
        },
        { timeout: 20_000 },
      )
      .toBe("done");
  } finally {
    await page.unrouteAll({ behavior: "wait" });
    await page.goto("about:blank");
    await expect
      .poll(async () => (await backupsOf()).every((backup) => backup.state !== "running"), {
        timeout: 20_000,
      })
      .toBe(true);
    for (const backup of await backupsOf()) {
      if (!beforeIds.has(backup.id)) {
        await node.call("DELETE", `/v1/backups/${backup.id}`);
      }
    }
  }
});

/** Maximum length enforced by `Scalars.Name` (`packages/contract/src/Scalars.ts`). */
const MAX_NAME = 64;
const UNLIMITED = { cpuMillis: null, memoryMiB: null, diskMiB: null };

const maxName = (prefix: string) =>
  `${prefix}-${Date.now().toString(36)}-${"w".repeat(MAX_NAME)}`.slice(0, MAX_NAME);

/**
 * A 238-character hostname, the longest an HTTP domain takes: `_alloco-verify.` in front of it
 * makes the 253 characters DNS allows. Three 63-character labels, then `x….test`.
 */
const maxHostname = () => {
  const label = (fill: string) => `${Date.now().toString(36)}${fill.repeat(63)}`.slice(0, 63);
  return `${label("a")}.${label("b")}.${label("c")}.${"x".repeat(41)}.test`;
};

/** Host port of the max-length server's TCP+UDP pair, clear of the other flows' ranges. */
const PAIR_PORT = 45200;

const orgRoutes = (org: string) => [
  `/o/${org}`,
  `/o/${org}/projects`,
  `/o/${org}/history`,
  `/o/${org}/members`,
  `/o/${org}/roles`,
  `/o/${org}/budget`,
  `/o/${org}/integrations`,
  `/o/${org}/settings`,
  `/o/${org}/shared`,
];

/** Visits every route, waits for its screen to settle, and checks for errors or horizontal overflow. */
const sweep = async (
  page: Page,
  routes: ReadonlyArray<string>,
  problems: ReadonlyArray<string>,
) => {
  for (const route of routes) {
    await page.goto(route, { waitUntil: "domcontentloaded" });
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('[data-slot="spinner"]')).toHaveCount(0, { timeout: 15_000 });
    if (route.endsWith("/console")) {
      await expect(page.getByRole("main").getByText("Connecting", { exact: true })).toHaveCount(0, {
        timeout: 20_000,
      });
    }
    const { scrollWidth, innerWidth } = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    expect(scrollWidth, `${route} overflowed horizontally`).toBeLessThanOrEqual(innerWidth + 1);
    expect(problems, `errors on ${route}`).toEqual([]);
  }
};

test(
  "renders every org route for an empty organisation without errors or overflow",
  { tag: "@mobile" },
  async ({ page, request, problems }) => {
    const node = await other(request);
    const org = await node.call<{ id: string }>("POST", "/v1/orgs", {
      name: `empty-${Date.now().toString(36)}`,
      budget: UNLIMITED,
    });
    try {
      await openHome(page);
      await sweep(page, orgRoutes(org.id), problems);
    } finally {
      await page.goto("about:blank");
      await node.call("DELETE", `/v1/orgs/${org.id}`);
    }
  },
);

test(
  "renders org, project and server routes with max-length names without errors or overflow",
  { tag: "@mobile" },
  async ({ page, request, problems }) => {
    const node = await other(request);
    let orgId: string | undefined;
    let projectId: string | undefined;
    let volumeId: string | undefined;
    let unitId: string | undefined;
    let rangeId: string | undefined;
    try {
      const org = await node.call<{ id: string }>("POST", "/v1/orgs", {
        name: maxName("o"),
        budget: UNLIMITED,
      });
      orgId = org.id;
      const range = await node.call<{ id: string }>("POST", `/v1/orgs/${orgId}/port-ranges`, {
        fromPort: PAIR_PORT,
        toPort: PAIR_PORT + 9,
      });
      rangeId = range.id;
      const project = await node.call<{ id: string }>("POST", `/v1/orgs/${orgId}/projects`, {
        name: maxName("p"),
      });
      projectId = project.id;
      const volume = await node.call<{ id: string }>("POST", `/v1/projects/${projectId}/volumes`, {
        name: maxName("v"),
        capBytes: 1024 ** 3,
        ownerUid: 1000,
        ownerGid: 1000,
      });
      volumeId = volume.id;
      const made = await node.call<{ unit: { id: string }; operationId: string | null }>(
        "POST",
        `/v1/projects/${projectId}/units`,
        {
          name: maxName("s"),
          kind: "app",
          process: {
            image: "registry.example/web:1",
            user: { uid: 1000, gid: 1000 },
            cmd: ["serve", "--port", "8080"],
            console: true,
          },
          mounts: [{ volumeId, target: "/data" }],
          // Web and game at once, so the Domains card offers both kinds and the pair reads as one.
          ports: [
            { containerPort: 8080, protocol: "tcp", http: true },
            { containerPort: 6567, protocol: "tcp", hostPort: PAIR_PORT },
            { containerPort: 6567, protocol: "udp", hostPort: PAIR_PORT },
          ],
          start: true,
        },
      );
      unitId = made.unit.id;
      if (made.operationId !== null) await node.wait(made.operationId);
      const ports = await node.call<{ ports: Array<{ id: string; http: boolean }> }>(
        "GET",
        `/v1/units/${unitId}/ports`,
      );
      await node.call("POST", `/v1/units/${unitId}/domains`, {
        portId: ports.ports.find((port) => port.http)?.id,
        hostname: maxHostname(),
      });
      const backedUp = await node.call<{ operationId: string }>(
        "POST",
        `/v1/volumes/${volumeId}/backups`,
      );
      await node.wait(backedUp.operationId);

      await openHome(page);
      await sweep(
        page,
        [
          "/orgs",
          ...orgRoutes(orgId),
          `/o/${orgId}/projects/${projectId}`,
          `/o/${orgId}/projects/${projectId}/builds`,
          `/o/${orgId}/projects/${projectId}/volumes`,
          `/o/${orgId}/projects/${projectId}/variables`,
          `/o/${orgId}/projects/${projectId}/network`,
          `/o/${orgId}/projects/${projectId}/access`,
          `/o/${orgId}/projects/${projectId}/history`,
          `/o/${orgId}/projects/${projectId}/new`,
          `/o/${orgId}/servers/${unitId}`,
          `/o/${orgId}/servers/${unitId}/console`,
          `/o/${orgId}/servers/${unitId}/files`,
          `/o/${orgId}/servers/${unitId}/backups`,
          `/o/${orgId}/servers/${unitId}/variables`,
          `/o/${orgId}/servers/${unitId}/volumes`,
          `/o/${orgId}/servers/${unitId}/settings`,
          `/o/${orgId}/servers/${unitId}/network`,
          `/o/${orgId}/servers/${unitId}/access`,
          `/o/${orgId}/servers/${unitId}/history`,
        ],
        problems,
      );
    } finally {
      await page.goto("about:blank");
      if (unitId !== undefined) {
        const deleting = await node.call<{ operationId: string }>("DELETE", `/v1/units/${unitId}`);
        await node.wait(deleting.operationId);
      }
      if (volumeId !== undefined) {
        await node.call("DELETE", `/v1/volumes/${volumeId}?deleteBackups=true`);
      }
      if (rangeId !== undefined && orgId !== undefined) {
        await node.call("DELETE", `/v1/orgs/${orgId}/port-ranges/${rangeId}`);
      }
      if (projectId !== undefined) await node.call("DELETE", `/v1/projects/${projectId}`);
      if (orgId !== undefined) await node.call("DELETE", `/v1/orgs/${orgId}`);
    }
  },
);

test(
  "filters activity by project, server and event type and opens runs separately",
  { tag: "@mobile" },
  async ({ page, request }) => {
    const node = await other(request);
    await openHome(page);
    await page.goto(`/o/${node.org}/history`);
    const main = page.getByRole("main");
    const filters = main.getByRole("button", { name: /^Filters/u });
    const grouping = main.getByRole("checkbox", { name: "Group related events" });
    const search = main.getByRole("textbox", { name: "Search activity" });
    await expect(filters).toHaveAttribute("aria-expanded", "false");
    await expect(main.getByRole("button", { name: /^(Summary|All events)$/u })).toHaveCount(0);
    const searchBox = main.locator('[data-slot="input-group"]').filter({
      has: page.getByRole("textbox", { name: "Search activity" }),
    });
    const bounds = await filters.boundingBox();
    expect(await searchBox.boundingBox()).toMatchObject({ y: bounds?.y, height: bounds?.height });
    await filters.click();
    await expect(grouping).toBeChecked();
    const choose = async (label: string, option: string) => {
      await main.getByRole("combobox", { name: label, exact: true }).click();
      await page.getByRole("option", { name: option, exact: true }).click();
    };
    await choose("Project", "survival");
    await choose("Server", "paper");
    await choose("Event type", "Server lifecycle");
    const match = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return (
        url.pathname === "/v1/history" &&
        url.searchParams.get("scope") === `unit:${node.paper}` &&
        url.searchParams.get("category") === "servers" &&
        url.searchParams.get("search") === "paper"
      );
    });
    await search.fill("paper");
    expect((await match).ok()).toBe(true);
    await expect(main.locator("ol li").first()).toContainText("paper");
    await grouping.click();
    await expect(grouping).not.toBeChecked();
    await filters.click();
    await expect(grouping).toBeHidden();
    await expect(filters).toHaveAccessibleName("Filters (4)");
    await expect(search).toHaveValue("paper");
    await filters.click();
    await expect(grouping).not.toBeChecked();
    await search.fill("no-such-event-in-this-history");
    await main.getByRole("button", { name: "Clear filters" }).click();
    await expect(grouping).toBeChecked();
    await expect(filters).toHaveAccessibleName("Filters");
    await expect(search).toHaveValue("");
    await expect(main.getByRole("combobox", { name: "Project", exact: true })).toContainText(
      "All projects",
    );
    await expect(main.getByRole("combobox", { name: "Server", exact: true })).toContainText(
      "All servers",
    );
    await page.goto(`/o/${node.org}/servers/${node.paper}/history`);
    await filters.click();
    await grouping.click();
    await filters.click();
    await main.getByRole("button", { name: "Runs", exact: true }).click();
    await expect(
      main.getByRole("list", { name: "Run history" }).or(main.getByText("No runs yet")),
    ).toBeVisible();
    await main.getByRole("button", { name: "Back to activity" }).click();
    await expect(search).toBeVisible();
    await expect(filters).toHaveAccessibleName("Filters (1)");
    await filters.click();
    await expect(grouping).not.toBeChecked();
    await main.getByRole("button", { name: "Reset filters" }).click();
    await expect(grouping).toBeChecked();
    await page.goto(`/o/${node.org}/projects/${node.project}/history`);
    const operations = main.getByRole("button", { name: "Operations", exact: true });
    await operations.press("Enter");
    const back = main.getByRole("button", { name: "Back to activity" });
    await expect(back).toBeFocused();
    await expect(main.getByRole("combobox", { name: "Operation status" })).toBeVisible();
    await back.press("Enter");
    await expect(operations).toBeFocused();
    await expect(search).toBeVisible();
  },
);

test(
  "creates a game server through the quick path, its port published",
  { tag: "@mobile" },
  async ({ page, request }) => {
    const node = await other(request);
    const stamp = Date.now().toString(36);
    const slug = `smoke-quick-${stamp}`;
    const name = `quick-${stamp}`;
    const recipe = await node.call<{ id: string }>("POST", "/v1/recipes", {
      slug,
      name: `Quick ${stamp}`,
      yaml: [
        `slug: ${slug}`,
        `name: Quick ${stamp}`,
        "runtime:",
        "  image: registry.example/paper@sha256:fake",
        "  user: { uid: 1000, gid: 1000 }",
        '  cmd: ["java", "-jar", "paper.jar"]',
        "  workingDir: /data",
        "  console: true",
        "limits: { cpuMillis: 500, memoryMiB: 512 }",
        "ports:",
        "  - { name: game, containerPort: 25565 }",
        "volumes:",
        "  - { name: data, target: /data, sizeGiB: 1 }",
        "variables:",
        "  ACCEPT_EULA:",
        "    description: Accept the EULA.",
        "    type: boolean",
        "    required: true",
        '  SLOTS: { type: integer, min: 1, max: 20, default: "10" }',
        "install:",
        "  - name: Download",
        '    shell: { script: "echo downloading" }',
      ].join("\n"),
    });
    const range = await node.call<{ id: string }>("POST", `/v1/orgs/${node.org}/port-ranges`, {
      fromPort: 45000,
      toPort: 45009,
    });
    try {
      await openHome(page);
      await page.goto(`/o/${node.org}/projects/${node.project}/new`);
      await page.getByRole("radio", { name: new RegExp(`Quick ${stamp}`, "u") }).click();
      const next = page.getByRole("button", { name: "Next", exact: true });
      await next.click();
      // Recipes skip resources and network: three steps, the new one announced by its heading.
      await expect(page.getByRole("heading", { name: "Basics", level: 2 })).toBeFocused();
      await expect(page.getByText("Step 2 of 3")).toBeVisible();
      await page.getByLabel("Name", { exact: true }).fill(name);
      await expect(page.getByText("Tick “Accept the EULA.” to continue.")).toBeVisible();
      await expect(next).toBeDisabled();
      // The checkbox's label holds its input, so clicking the words ticks it as a person would.
      await page.locator("label").filter({ hasText: "Accept the EULA." }).click();
      await expect(next).toBeEnabled();
      await next.click();
      await expect(page.getByText("Step 3 of 3")).toBeVisible();
      await expect(page.getByText(/^25565\/tcp, public port 4500\d$/u)).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Customize resources & network" }),
      ).toBeVisible();
      await page.getByRole("button", { name: "Create server", exact: true }).click();
      await page.getByRole("button", { name: "Open server", exact: true }).click();
      await expect(page.getByRole("heading", { name, level: 1 })).toBeVisible();
      await expect(
        page.getByRole("button", { name: /^Copy 203\.0\.113\.7:4500\d, public port$/u }).first(),
      ).toBeVisible();
      // The Variables tab edits a recipe's typed variable through its typed control.
      const listed = await node.call<{ units: Array<{ id: string; name: string }> }>(
        "GET",
        `/v1/projects/${node.project}/units`,
      );
      const server = listed.units.find((unit) => unit.name === name);
      await page.goto(`/o/${node.org}/servers/${server?.id ?? ""}/variables`);
      await page.getByRole("button", { name: "Actions for SLOTS" }).click();
      await page.getByRole("menuitem", { name: "Edit…", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "Edit SLOTS" });
      await expect(dialog.getByText("Recipe whole number, 1 to 20")).toBeVisible();
      await expect(dialog.getByRole("checkbox", { name: /Secret/u })).toHaveCount(0);
      const slots = dialog.getByRole("spinbutton", { name: "Value" });
      await slots.fill("30");
      await expect(dialog.getByText("SLOTS must be between 1 and 20.")).toBeVisible();
      await expect(dialog.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
      await slots.fill("12");
      await dialog.getByRole("button", { name: "Save", exact: true }).click();
      await expect(dialog).toBeHidden();
      const vars = await node.call<{ variables: Array<{ key: string; value: string | null }> }>(
        "GET",
        `/v1/units/${server?.id ?? ""}/variables`,
      );
      expect(vars.variables.find((each) => each.key === "SLOTS")?.value).toBe("12");
    } finally {
      await page.goto("about:blank");
      const units = await node.call<{ units: Array<{ id: string; name: string }> }>(
        "GET",
        `/v1/projects/${node.project}/units`,
      );
      const made = units.units.find((unit) => unit.name === name);
      if (made !== undefined) {
        const deleting = await node.call<{ operationId: string }>("DELETE", `/v1/units/${made.id}`);
        await node.wait(deleting.operationId);
      }
      const volumes = await node.call<{ volumes: Array<{ id: string; name: string }> }>(
        "GET",
        `/v1/projects/${node.project}/volumes`,
      );
      const data = volumes.volumes.find((volume) => volume.name === `${name}_data`);
      if (data !== undefined)
        await node.call("DELETE", `/v1/volumes/${data.id}?deleteBackups=true`);
      await node.call("DELETE", `/v1/recipes/${recipe.id}`);
      await node.call("DELETE", `/v1/orgs/${node.org}/port-ranges/${range.id}`);
    }
  },
);

test("lands a friend invited to one server on that server", async ({ page, request }) => {
  const node = await other(request);
  await page.context().clearCookies();
  const roles = await node.call<{ roles: Array<{ id: string; name: string }> }>(
    "GET",
    `/v1/orgs/${node.org}/roles`,
  );
  const role = roles.roles.find((each) => each.name === "Operator")?.id ?? "";
  const invite = await node.call<{ code: string }>("POST", "/v1/invites", {
    scope: `unit:${node.paper}`,
    roleId: role,
  });
  const password = "friend-password-123";
  await page.goto(`/invite?code=${encodeURIComponent(invite.code)}`);
  await page.getByLabel("Username").fill(`friend-${Date.now().toString(36)}`);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByLabel("Confirm password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Create account and join", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/o/${node.org}/servers/${node.paper}$`, "u"));
  await expect(page.getByRole("heading", { name: "paper", level: 1 })).toBeVisible();
});

test("runs only the recipes a node admin allows an organisation", async ({ page, request }) => {
  const node = await other(request);
  const stamp = Date.now().toString(36);
  const slug = `smoke-allowed-${stamp}`;
  const allowed = `Allowed ${stamp}`;
  const recipe = await node.call<{ id: string }>("POST", "/v1/recipes", {
    slug,
    name: allowed,
    yaml: [
      `slug: ${slug}`,
      `name: ${allowed}`,
      "runtime:",
      "  image: registry.example/paper@sha256:fake",
      "  user: { uid: 1000, gid: 1000 }",
      '  cmd: ["java", "-jar", "paper.jar"]',
      "  workingDir: /data",
      "volumes:",
      "  - { name: data, target: /data, sizeGiB: 1 }",
      "install:",
      "  - name: Download",
      '    shell: { script: "echo downloading" }',
    ].join("\n"),
  });
  // Its own organisation, so a policy left behind by a failure never reaches the other flows.
  const org = await node.call<{ id: string }>("POST", "/v1/orgs", {
    name: `recipes-${stamp}`,
    budget: UNLIMITED,
  });
  const project = await node.call<{ id: string }>("POST", `/v1/orgs/${org.id}/projects`, {
    name: "lobby",
  });
  try {
    await openHome(page);
    await page.goto(`/o/${org.id}/settings`);
    await page.getByRole("button", { name: "Edit recipes", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Edit recipes" });
    await dialog.locator("label").filter({ hasText: "Only run recipes" }).click();
    await dialog.getByRole("button", { name: "Chosen recipes", exact: true }).click();
    // Choosing starts from every recipe on the node: untick them all, then tick the one allowed.
    const list = dialog.getByRole("list", { name: "Recipes", exact: true });
    const ticked = list.getByRole("checkbox", { checked: true });
    await expect(ticked).not.toHaveCount(0);
    for (let left = await ticked.count(); left > 0; left -= 1) await ticked.first().click();
    await expect(dialog.getByText(/^None allowed: nobody can create a server/u)).toBeVisible();
    await list.locator("label").filter({ hasText: allowed }).click();
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByRole("main").getByText(allowed, { exact: true })).toBeVisible();

    await page.goto(`/o/${org.id}/projects/${project.id}/new`);
    await expect(page.getByRole("heading", { name: "New server", level: 1 })).toBeVisible();
    await expect(page.getByText("This organisation only runs recipes")).toBeVisible();
    await expect(page.getByRole("radio", { name: new RegExp(`^${allowed}`, "u") })).toBeVisible();
    await expect(page.getByRole("radio", { name: /^Paper/u })).toHaveCount(0);
    await expect(page.getByRole("radio", { name: /^Custom image/u })).toHaveCount(0);
    await expect(page.getByRole("radiogroup", { name: "Apps and services" })).toHaveCount(0);
    await expect(page.getByRole("radiogroup", { name: "Git builds" })).toHaveCount(0);
  } finally {
    await page.goto("about:blank");
    await node.call("DELETE", `/v1/projects/${project.id}`);
    await node.call("DELETE", `/v1/orgs/${org.id}`);
    await node.call("DELETE", `/v1/recipes/${recipe.id}`);
  }
});

test("lets a friend invited as Host run a recipe server, and offers them nothing else", async ({
  page,
  request,
}) => {
  const node = await other(request);
  await page.context().clearCookies();
  const roles = await node.call<{ roles: Array<{ id: string; name: string }> }>(
    "GET",
    `/v1/orgs/${node.org}/roles`,
  );
  const host = roles.roles.find((each) => each.name === "Host")?.id ?? "";
  const invite = await node.call<{ code: string }>("POST", "/v1/invites", {
    scope: `project:${node.project}`,
    roleId: host,
  });
  const stamp = Date.now().toString(36);
  const name = `hosted-${stamp}`;
  const password = "friend-password-123";
  try {
    await page.goto(`/invite?code=${encodeURIComponent(invite.code)}`);
    await expect(page.getByText("Host", { exact: true })).toBeVisible();
    await page.getByLabel("Username").fill(`host-${stamp}`);
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByLabel("Confirm password", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Create account and join", exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/o/${node.org}/projects/${node.project}$`, "u"));
    await expect(page.getByRole("heading", { name: "survival", level: 1 })).toBeVisible();
    await page.getByRole("button", { name: "New server", exact: true }).first().click();
    await expect(page.getByRole("heading", { name: "New server", level: 1 })).toBeVisible();
    await expect(page.getByText("From a recipe", { exact: true })).toBeVisible();
    await page.getByRole("radio", { name: /^Paper/u }).click();
    await expect(page.getByRole("radio", { name: /^Custom image/u })).toHaveCount(0);
    await expect(page.getByRole("radiogroup", { name: "Apps and services" })).toHaveCount(0);
    await expect(page.getByRole("radiogroup", { name: "Git builds" })).toHaveCount(0);
    const next = page.getByRole("button", { name: "Next", exact: true });
    await next.click();
    await page.getByLabel("Name", { exact: true }).fill(name);
    await next.click();
    await page.getByRole("button", { name: "Create server", exact: true }).click();
    await page.getByRole("button", { name: "Open server", exact: true }).click();
    await expect(page.getByRole("heading", { name, level: 1 })).toBeVisible();
  } finally {
    await page.goto("about:blank");
    const units = await node.call<{ units: Array<{ id: string; name: string }> }>(
      "GET",
      `/v1/projects/${node.project}/units`,
    );
    const made = units.units.find((unit) => unit.name === name);
    if (made !== undefined) {
      const deleting = await node.call<{ operationId: string }>("DELETE", `/v1/units/${made.id}`);
      await node.wait(deleting.operationId);
    }
    const volumes = await node.call<{ volumes: Array<{ id: string; name: string }> }>(
      "GET",
      `/v1/projects/${node.project}/volumes`,
    );
    const world = volumes.volumes.find((volume) => volume.name === `${name}_world`);
    if (world !== undefined) {
      await node.call("DELETE", `/v1/volumes/${world.id}?deleteBackups=true`);
    }
  }
});

test("checks for an alloco release on Node › System, and follows the update it starts", async ({
  page,
  refusals,
}) => {
  // The fake node answers ready; a 503 would only say it is not yet, and the card shows its version.
  refusals.push({ method: "GET", path: "/v1/readyz", status: 503 });
  await openHome(page);
  await page.goto("/node/system");
  const card = page
    .locator('[data-slot="card"]')
    .filter({ has: page.getByRole("heading", { name: "Updates", exact: true }) });
  await expect(card.getByText("Running version")).toBeVisible();
  await expect(card.getByText("Updating from the panel is off.")).toHaveCount(0);

  const check = card.getByRole("button", { name: "Check for updates", exact: true });
  await check.click();
  await expect(card.getByText("Update available", { exact: true })).toBeVisible();
  const update = card.getByRole("button", { name: /^Update to \d/u });
  await expect(update).toBeVisible();
  const version = ((await update.textContent()) ?? "").replace("Update to", "").trim();
  expect(version).not.toBe("");

  await update.click();
  const confirm = page.getByRole("alertdialog", { name: `Update alloco to ${version}?` });
  await expect(confirm).toContainText("15 to 60 seconds");
  await expect(confirm).toContainText("on its own");
  await confirm.getByRole("button", { name: `Update to ${version}`, exact: true }).click();
  await expect(confirm).toBeHidden();

  // The fake updater records the update running, then done a few seconds later.
  const followed = card.getByRole("status");
  await expect(followed).toContainText("The panel reconnects once alloco answers again.");
  await expect(check).toBeDisabled();
  await expect(followed).toContainText(`Updated to ${version}.`, { timeout: 20_000 });
  await expect(card.getByText("Updated", { exact: true })).toBeVisible();
  await expect(check).toBeEnabled();
});

type Node = Awaited<ReturnType<typeof other>>;

/**
 * A Cloudflare integration for `zone`. The fake node's in-memory Cloudflare
 * (`gateway/FakeCloudflareDns.ts`) knows every zone and admits every token.
 */
const cloudflareFor = (node: Node, zone: string) =>
  node.call<{ id: string }>("POST", `/v1/orgs/${node.org}/integrations`, {
    name: `Smoke ${zone}`,
    kind: "cloudflare",
    address: zone,
    credential: "smoke-token",
  });

/** Removes an integration once alloco has deleted the records it kept through it. */
const dropIntegration = async (node: Node, id: string) => {
  await expect
    .poll(() => node.status("DELETE", `/v1/orgs/${node.org}/integrations/${id}`), {
      timeout: 20_000,
    })
    .toBe(204);
};

const GAME_PORT = 45100;

/** A stopped server whose TCP port is published on `GAME_PORT`, and how to take it down again. */
const gameServer = async (node: Node, stamp: string) => {
  const range = await node.call<{ id: string }>("POST", `/v1/orgs/${node.org}/port-ranges`, {
    fromPort: GAME_PORT,
    toPort: GAME_PORT + 9,
  });
  const made = await node.call<{ unit: { id: string }; operationId: string | null }>(
    "POST",
    `/v1/projects/${node.project}/units`,
    {
      name: `named-${stamp}`,
      kind: "app",
      process: {
        image: "registry.example/web:1",
        user: { uid: 1000, gid: 1000 },
        cmd: ["serve"],
      },
      ports: [{ containerPort: 25565, protocol: "tcp", hostPort: GAME_PORT }],
      start: false,
    },
  );
  if (made.operationId !== null) await node.wait(made.operationId);
  return {
    unit: made.unit.id,
    remove: async () => {
      const deleting = await node.call<{ operationId: string }>(
        "DELETE",
        `/v1/units/${made.unit.id}`,
      );
      await node.wait(deleting.operationId);
      await node.call("DELETE", `/v1/orgs/${node.org}/port-ranges/${range.id}`);
    },
  };
};

test("claims a domain whose DNS records alloco keeps at Cloudflare", async ({ page, request }) => {
  const node = await other(request);
  const zone = `smoke-${Date.now().toString(36)}.test`;
  const hostname = `site.${zone}`;
  const integration = await cloudflareFor(node, zone);
  const units = await node.call<{ units: Array<{ id: string; name: string }> }>(
    "GET",
    `/v1/projects/${node.project}/units`,
  );
  const map = units.units.find((unit) => unit.name === "map")?.id ?? "";
  try {
    await openHome(page);
    await page.goto(`/o/${node.org}/servers/${map}/network`);
    await page.getByRole("button", { name: "Claim domain", exact: true }).click();
    await expect(page.getByRole("dialog").getByLabel("Port", { exact: true })).toContainText(
      "8080/tcp (HTTP)",
    );
    await page.getByLabel("Hostname", { exact: true }).fill(hostname);
    await page.getByLabel("Cloudflare integration", { exact: true }).click();
    await page.getByRole("option", { name: `Smoke ${zone} (${zone})` }).click();
    await page.locator("label").filter({ hasText: "Create the DNS records for me" }).click();
    await expect(
      page.locator("label").filter({ hasText: "Proxy through Cloudflare (orange cloud)" }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Claim", exact: true }).click();
    const row = page.getByRole("row").filter({ hasText: hostname }).first();
    await expect(row).toContainText("Synced", { timeout: 20_000 });
  } finally {
    await page.goto("about:blank");
    const claimed = await node.call<{ domains: Array<{ id: string; hostname: string }> }>(
      "GET",
      `/v1/units/${map}/domains`,
    );
    for (const domain of claimed.domains.filter((each) => each.hostname === hostname)) {
      await node.call("DELETE", `/v1/units/${map}/domains/${domain.id}`);
    }
    await dropIntegration(node, integration.id);
  }
});

test("names a published game port through Cloudflare, shows it as its address, then releases it", async ({
  page,
  request,
}) => {
  const node = await other(request);
  const stamp = Date.now().toString(36);
  const zone = `smoke-${stamp}.test`;
  const hostname = `play.${zone}`;
  const integration = await cloudflareFor(node, zone);
  const server = await gameServer(node, stamp);
  const named = page.getByRole("button", { name: `Copy ${hostname}:${GAME_PORT}, public port` });
  try {
    await openHome(page);
    await page.goto(`/o/${node.org}/servers/${server.unit}/network`);
    const claim = page.getByRole("button", { name: "Claim domain", exact: true });
    await claim.click();
    const dialog = page.getByRole("dialog", { name: "Claim domain" });
    await expect(dialog.getByLabel("Port", { exact: true })).toContainText(
      `25565/tcp, public port ${GAME_PORT}`,
    );
    await dialog.getByLabel("Hostname", { exact: true }).fill(hostname);
    await expect(dialog.getByLabel("Cloudflare integration", { exact: true })).toContainText(zone);
    await dialog.getByRole("button", { name: "Claim", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    const row = page.getByRole("row").filter({ hasText: hostname }).first();
    await expect(row).toContainText(`Direct (${GAME_PORT})`);
    await expect(row).toContainText("DNS only");
    await expect(row).toContainText("Synced", { timeout: 20_000 });
    // One integration holds the zone, and a direct domain takes nothing else: nothing to edit.
    await expect(row.getByRole("button", { name: `Edit ${hostname}`, exact: true })).toHaveCount(0);

    await tab(page, "Overview");
    await expect(named.first()).toBeVisible();

    await tab(page, "Network");
    await row.getByRole("button", { name: `Release ${hostname}`, exact: true }).click();
    await expect(page.getByRole("row").filter({ hasText: hostname })).toHaveCount(0);
    await expect(claim).toBeFocused();
    await expect(named).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: `Copy 203.0.113.7:${GAME_PORT}, public port` }).first(),
    ).toBeVisible();
  } finally {
    await page.goto("about:blank");
    await server.remove();
    await dropIntegration(node, integration.id);
  }
});

test("shows the records to add by hand for a game port's domain without an integration", async ({
  page,
  request,
}) => {
  const node = await other(request);
  const stamp = Date.now().toString(36);
  const hostname = `play.smoke-${stamp}.test`;
  const server = await gameServer(node, stamp);
  const sent: Array<string> = [];
  page.on("request", (each) => {
    if (each.method() === "POST" && pathOf(each.url()).endsWith("/domains")) sent.push(each.url());
  });
  try {
    await openHome(page);
    await page.goto(`/o/${node.org}/servers/${server.unit}/network`);
    await page.getByRole("button", { name: "Claim domain", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Claim domain" });
    await expect(dialog.getByText(/has no Cloudflare integration/u)).toBeVisible();
    await dialog.getByLabel("Hostname", { exact: true }).fill(hostname);
    await expect(dialog.getByText(`${hostname}:${GAME_PORT}`, { exact: true })).toBeVisible();
    await expect(dialog.getByText("203.0.113.7", { exact: true })).toBeVisible();
    await expect(dialog.getByText("2001:db8::7", { exact: true })).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Copy A record name" })).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Claim", exact: true })).toHaveCount(0);
    await dialog.getByRole("button", { name: "Done", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText("No domains yet", { exact: true })).toBeVisible();
    expect(sent).toEqual([]);
  } finally {
    await page.goto("about:blank");
    await server.remove();
  }
});

test("focuses a form dialog's first field and returns focus to its opener on close", async ({
  page,
  request,
}) => {
  const node = await other(request);
  await openHome(page);
  await page.goto(`/o/${node.org}/integrations`);
  const add = page.getByRole("button", { name: "Add integration", exact: true });
  await add.click();
  const dialog = page.getByRole("dialog", { name: "Add integration" });
  await expect(dialog.getByLabel("Name", { exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(add).toBeFocused();

  await page.goto("/node/system");
  const card = page
    .locator('[data-slot="card"]')
    .filter({ has: page.getByRole("heading", { name: "Docker Hub", exact: true }) });
  const edit = card.getByRole("button", { name: /^(Add account|Edit)$/u });
  await edit.click();
  const account = page.getByRole("dialog", { name: /Docker Hub account$/u });
  await expect(account.getByLabel("Username", { exact: true })).toBeFocused();
  // A spaced token is refused inline, not only on the disabled button's tooltip touch never shows.
  await account.getByLabel(/^(New )?access token$/iu).fill("dckr pat");
  await expect(account.getByRole("alert")).toHaveText("The access token cannot contain spaces.");
  await account.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(account).toBeHidden();
  await expect(edit).toBeFocused();
});

test("adds a Git integration that builds fetch private repositories with", async ({
  page,
  request,
}) => {
  const node = await other(request);
  const name = `Repos ${Date.now().toString(36)}`;
  try {
    await openHome(page);
    await page.goto(`/o/${node.org}/integrations`);
    await page.getByRole("button", { name: "Add integration", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Add integration" });
    await dialog.getByLabel("Type", { exact: true }).click();
    await page.getByRole("option", { name: "Git", exact: true }).click();
    await dialog.getByLabel("Name", { exact: true }).fill(name);
    await dialog.getByLabel("Address", { exact: true }).fill("https://github.com/acme");
    await dialog.getByLabel("Access token", { exact: true }).fill("ghp_smoke");
    await dialog.getByRole("button", { name: "Add integration", exact: true }).click();
    await expect(dialog).toBeHidden();
    const item = page.getByRole("listitem").filter({ hasText: name });
    await expect(item).toContainText("Git");
    await expect(item).toContainText("https://github.com/acme");
    await expect(item).toContainText("Token stored");
  } finally {
    await page.goto("about:blank");
    const listed = await node.call<{ integrations: Array<{ id: string; name: string }> }>(
      "GET",
      `/v1/orgs/${node.org}/integrations`,
    );
    for (const made of listed.integrations.filter((each) => each.name === name)) {
      await dropIntegration(node, made.id);
    }
  }
});

test("keeps the next build argument's secret masked, and focus in the list, as rows go", async ({
  page,
  request,
}) => {
  const node = await other(request);
  await openHome(page);
  await page.goto(`/o/${node.org}/projects/${node.project}/builds`);
  await page.getByRole("button", { name: "New build", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "New build" });
  await dialog.getByRole("button", { name: /^Advanced/u }).click();
  const add = dialog.getByRole("button", { name: "Add argument", exact: true });
  for (const [name, value] of [
    ["FIRST", "one"],
    ["SECOND", "two"],
    ["THIRD", "three"],
    ["FOURTH", "four"],
  ] as const) {
    await add.click();
    // Add argument puts focus on the new row's name.
    await expect(dialog.getByLabel("Name of argument", { exact: true })).toBeFocused();
    await page.keyboard.type(name);
    await dialog
      .getByRole("listitem")
      .filter({ has: page.getByLabel(`Name of ${name}`) })
      .getByText("Secret")
      .click();
    await dialog.getByLabel(`Value of ${name}`, { exact: true }).fill(value);
  }
  await dialog.getByRole("button", { name: "Show FIRST", exact: true }).click();
  await expect(dialog.getByLabel("Value of FIRST", { exact: true })).toHaveAttribute(
    "type",
    "text",
  );
  await dialog.getByRole("button", { name: "Remove FIRST", exact: true }).click();
  // The revealed input went with its row: the next secret stays masked.
  await expect(dialog.getByLabel("Value of SECOND", { exact: true })).toHaveAttribute(
    "type",
    "password",
  );
  await expect(dialog.getByRole("button", { name: "Remove SECOND", exact: true })).toBeFocused();
  // A middle row hands focus to the row after it, the last row to the row before it.
  await dialog.getByRole("button", { name: "Remove THIRD", exact: true }).click();
  await expect(dialog.getByRole("button", { name: "Remove FOURTH", exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog.getByRole("button", { name: "Remove SECOND", exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog.getByRole("listitem")).toHaveCount(0);
  await expect(add).toBeFocused();
});

test("says why a rebuild was refused", async ({ page, request, refusals }) => {
  const node = await other(request);
  const builds = `/v1/projects/${node.project}/builds`;
  const made = await node.call<{ buildId: string }>("POST", builds, {
    repository: "https://github.com/acme/rebuild",
    ref: "main",
    args: { VERSION: { value: "1.2" }, TOKEN: { value: "s3cret", secret: true } },
  });
  await expect
    .poll(
      async () =>
        (await node.call<{ build: { state: string } }>("GET", `/v1/builds/${made.buildId}`)).build
          .state,
      { timeout: 20_000 },
    )
    .not.toBe("running");
  refusals.push({ method: "POST", path: builds, status: 409 });
  await page.route(`**${builds}`, (route) =>
    route.request().method() === "POST"
      ? route.fulfill({
          status: 409,
          contentType: "application/problem+json",
          body: JSON.stringify({ title: "The repository moved." }),
        })
      : route.fallback(),
  );
  await openHome(page);
  await page.goto(`/o/${node.org}/projects/${node.project}/builds`);
  const row = page.getByRole("row").filter({ hasText: "acme/rebuild" }).first();
  await row.getByRole("button", { name: "Rebuild", exact: true }).click();
  await expect(
    page.getByRole("region", { name: "Notifications" }).getByText("The repository moved."),
  ).toBeVisible();
});

test("keeps a new backup policy's backups in an S3 bucket", async ({ page, request }) => {
  const node = await other(request);
  const stamp = Date.now().toString(36);
  const store = await node.call<{ id: string }>("POST", `/v1/orgs/${node.org}/integrations`, {
    name: `Offsite ${stamp}`,
    kind: "s3",
    address: "https://s3.eu-west-1.amazonaws.com",
    accessKeyId: "AKIASMOKE",
    credential: "smoke-secret",
  });
  const policy = `offsite-${stamp}`;
  try {
    await openHome(page);
    await page.goto(`/o/${node.org}/settings`);
    await page.getByRole("button", { name: "New policy", exact: true }).click();
    const create = page.getByRole("button", { name: "Create policy", exact: true });
    const form = page.locator("form").filter({ has: create });
    await form.getByLabel("Name", { exact: true }).fill(policy);
    await form.getByLabel("Destination", { exact: true }).click();
    await page
      .getByRole("option", { name: `S3: Offsite ${stamp} (https://s3.eu-west-1.amazonaws.com)` })
      .click();
    await expect(create).toBeDisabled();
    await form.getByLabel("Bucket", { exact: true }).fill("alloco-backups");
    await form.getByLabel("Prefix", { exact: true }).fill(`${stamp}/`);
    await create.click();
    const row = page.getByRole("button", { name: new RegExp(policy, "u") });
    await expect(row).toContainText("S3: alloco-backups");
    const saved = await node.call<{
      policies: Array<{ name: string; destination: Record<string, unknown> }>;
    }>("GET", `/v1/orgs/${node.org}/backup-policies`);
    expect(saved.policies.find((each) => each.name === policy)?.destination).toEqual({
      kind: "s3",
      integrationId: store.id,
      bucket: "alloco-backups",
      region: "us-east-1",
      prefix: `${stamp}/`,
      addressing: "path",
    });
  } finally {
    await page.goto("about:blank");
    const listed = await node.call<{ policies: Array<{ id: string; name: string }> }>(
      "GET",
      `/v1/orgs/${node.org}/backup-policies`,
    );
    for (const made of listed.policies.filter((each) => each.name === policy)) {
      await node.call("DELETE", `/v1/backup-policies/${made.id}`);
    }
    await dropIntegration(node, store.id);
  }
});

interface Process {
  readonly image: string;
  readonly capAdd: ReadonlyArray<string>;
  readonly shmSizeBytes: number | null;
  readonly cmd: ReadonlyArray<string> | null;
}

/** Edits `unit`'s process in its Settings tab: a command, /dev/shm and three capabilities. */
const editProcess = async (page: Page, org: string, unit: string) => {
  await page.goto(`/o/${org}/servers/${unit}/settings`);
  await page.getByRole("button", { name: "Edit", exact: true }).nth(1).click();
  const dialog = page.getByRole("dialog", { name: "Edit process" });
  const advanced = dialog.getByRole("button", { name: /^Advanced/u });
  // A process set past its image's defaults opens folded out already.
  if ((await advanced.getAttribute("aria-expanded")) !== "true") await advanced.click();
  await dialog.getByLabel("Command", { exact: true }).fill("serve\n--quiet");
  await dialog.getByLabel("Shared memory (/dev/shm, MiB)", { exact: true }).fill("4096");
  await expect(dialog.getByText(/at most the memory limit/u)).toBeVisible();
  await dialog.getByLabel("Shared memory (/dev/shm, MiB)", { exact: true }).fill("256");
  for (const capability of ["CHOWN", "SETUID", "SETGID"]) {
    await dialog.getByRole("checkbox", { name: new RegExp(`^${capability}`, "u") }).click();
  }
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await expect(dialog).toBeHidden({ timeout: 20_000 });
  const card = page.getByRole("main");
  await expect(card.getByText("CHOWN SETUID SETGID")).toBeVisible();
  await expect(card.getByText("256 MiB")).toBeVisible();
};

test("edits an app's whole process, and a custom game's, after creating them", async ({
  page,
  request,
}) => {
  const node = await other(request);
  const units = await node.call<{ units: Array<{ id: string; name: string }> }>(
    "GET",
    `/v1/projects/${node.project}/units`,
  );
  const map = units.units.find((unit) => unit.name === "map")?.id ?? "";
  const read = (unit: string) =>
    node.call<{ unit: { revision: number; config: { process: Process } } }>(
      "GET",
      `/v1/units/${unit}`,
    );
  const before = (await read(map)).unit.config.process;
  const game = await node.call<{ unit: { id: string }; operationId: string | null }>(
    "POST",
    `/v1/projects/${node.project}/units`,
    {
      name: `custom-${Date.now().toString(36)}`,
      kind: "game",
      process: { image: before.image, user: { uid: 1000, gid: 1000 }, cmd: ["serve"] },
    },
  );
  if (game.operationId !== null) await node.wait(game.operationId);
  try {
    await openHome(page);
    for (const unit of [map, game.unit.id]) {
      await editProcess(page, node.org, unit);
      const after = (await read(unit)).unit.config.process;
      expect(after).toMatchObject({
        image: before.image,
        cmd: ["serve", "--quiet"],
        capAdd: ["CHOWN", "SETUID", "SETGID"],
        shmSizeBytes: 256 * 1024 * 1024,
      });
    }
  } finally {
    await page.goto("about:blank").catch(() => undefined);
    const now = await read(map);
    const restored = await node.call<{ operationId: string | null }>("PATCH", `/v1/units/${map}`, {
      revision: now.unit.revision,
      process: before,
    });
    if (restored.operationId !== null) await node.wait(restored.operationId);
    const deleting = await node.call<{ operationId: string }>(
      "DELETE",
      `/v1/units/${game.unit.id}`,
    );
    await node.wait(deleting.operationId);
  }
});

test("invites a new node admin from the node's people, who joins with the link", async ({
  page,
  browser,
  request,
}) => {
  const node = await other(request);
  const username = `admin-${Date.now().toString(36)}`;
  const password = "second-admin-password-123";
  await openHome(page);
  await page.goto("/node/people");
  await page.getByRole("button", { name: "Invite person", exact: true }).click();
  const form = page.getByRole("dialog", { name: "Invite to this node" });
  await form.getByLabel("Role", { exact: true }).click();
  await page.getByRole("option", { name: "Node Admin", exact: true }).click();
  await expect(form.getByText("Node (all organisations)", { exact: true })).toBeVisible();
  await form.getByRole("button", { name: "Create invite link", exact: true }).click();
  const made = page.getByRole("dialog", { name: "Invite link created" });
  const link = await made.locator("code").innerText();
  await made.getByRole("button", { name: "Done", exact: true }).click();
  const invites = page.getByRole("list", { name: "Invite links" });
  await expect(invites.getByRole("listitem").first()).toContainText(
    /Node Admin\s*on\s*the whole node/u,
  );

  const context = await browser.newContext({
    baseURL: nodeOf(test.info().parallelIndex).url,
    storageState: SIGNED_OUT,
  });
  try {
    const guest = await context.newPage();
    await guest.goto(link);
    await expect(guest.getByText("Join this node as Node Admin.")).toBeVisible();
    await expect(guest.getByText("every organisation and the node itself")).toBeVisible();
    await guest.getByLabel("Username").fill(username);
    await guest.getByLabel("Password", { exact: true }).fill(password);
    await guest.getByLabel("Confirm password", { exact: true }).fill(password);
    await guest.getByRole("button", { name: "Create account and join", exact: true }).click();
    await expect(guest).not.toHaveURL(/\/invite/u);
    await guest.goto("/node/people");
    await expect(guest.getByRole("main").getByText(username, { exact: true })).toBeVisible();
    // A Node Admin hands the same on.
    await expect(guest.getByRole("button", { name: "Invite person", exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByRole("main").getByText(username, { exact: true })).toBeVisible();
    await expect(invites.getByText("Used", { exact: true }).first()).toBeVisible();
  } finally {
    await context.close();
    const left = await node.call<{ invites: Array<{ id: string; state: string }> }>(
      "GET",
      "/v1/node/invites",
    );
    for (const invite of left.invites.filter((each) => each.state === "pending")) {
      await node.call("DELETE", `/v1/invites/${invite.id}`);
    }
    const people = await node.call<{
      people: Array<{ id: string; username: string; nodeMembership: { id: string } | null }>;
    }>("GET", "/v1/people");
    const joined = people.people.find((each) => each.username === username);
    if (joined !== undefined) {
      if (joined.nodeMembership !== null) {
        await node.call("DELETE", `/v1/memberships/${joined.nodeMembership.id}`);
      }
      await node.call("PATCH", `/v1/people/${joined.id}`, { disabled: true });
    }
  }
});
