import { expect, type Page } from "@playwright/test";

import { isCompactViewport } from "../harness.ts";
import { test } from "./harness.ts";
import { fileRow, openTab } from "./screens.ts";

const title = (page: Page) => page.getByRole("heading", { level: 1 });

const pick = async (page: Page, action: string) => {
  await page.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: action }).click();
};

test("shows a change made elsewhere without a reload @mobile", async ({ page, node }) => {
  const { id, name, path } = await node.unit("creative");
  await page.goto(path);
  await expect(title(page)).toContainText(name);
  const renameTo = async (next: string) => {
    const { unit } = await node.call<{ unit: { revision: number } }>("GET", `/v1/units/${id}`);
    await node.call("PATCH", `/v1/units/${id}`, { name: next, revision: unit.revision });
  };
  await renameTo("creative-two");
  await expect(title(page)).toContainText("creative-two");
  await renameTo(name);
  await expect(title(page)).not.toContainText("creative-two");
  await expect(title(page)).toContainText(name);
});

const fresh = (name: string, project: string) => `${name}-${project}-${Date.now().toString(36)}`;

test("starts a server, stops it and renames it meanwhile @mobile", async ({ page, node }, {
  project,
}) => {
  const name = fresh("evening", project.name);
  const { path } = await node.create(name);
  await page.goto(path);
  const press = async (action: string) => {
    if (isCompactViewport(page))
      await page.getByRole("button", { name: /^Power actions/u }).click();
    await page.getByRole("button", { name: action, exact: true }).click();
  };
  await press("Start");
  await expect(page.getByRole("main").getByText("Running").first()).toBeVisible({
    timeout: 15_000,
  });

  await press("Stop");
  if (isCompactViewport(page)) await page.getByRole("button", { name: "Stop server" }).click();
  await expect(page.getByText("Stopping").first()).toBeVisible();

  // The node answers the stop once the server has exited, up to a minute later.
  await pick(page, "Rename");
  const rename = page.getByRole("dialog", { name: "Rename server" });
  await rename.getByRole("textbox", { name: "Name" }).fill(`${name}-2`);
  await rename.getByRole("button", { name: "Rename" }).click();
  await expect(rename).toHaveCount(0);
  await expect(title(page)).toContainText(`${name}-2`);
  await expect(page.getByText("Stopping").first()).toBeVisible();
});

test("deletes a server once someone types its name @mobile", async ({ page, node, refusals }, {
  project,
}) => {
  const name = fresh("doomed", project.name);
  const { id, path, projectPath } = await node.create(name);
  // The server is read once more as it goes.
  refusals.push({ method: "GET", path: `/v1/units/${id}`, status: 404 });
  await page.goto(projectPath);
  await page.locator(`main a[href="${path}"]`).first().click();
  await openTab(page, "Settings");
  await page.getByRole("button", { name: "Delete server" }).click();
  const remove = page.getByRole("alertdialog", { name: `Delete ${name}?` });
  const confirm = remove.getByRole("button", { name: `Delete ${name}` });
  await expect(confirm).toBeDisabled();
  await remove.getByRole("textbox").fill(name);
  await confirm.click();
  await expect(page).toHaveURL(projectPath);
  await expect(page.getByText(`${name} deleted`)).toBeVisible();
  // The panel refetches at most four reads a second, so a rights change just before can hold this one back.
  await expect(page.locator(`main a[href="${path}"]`)).toHaveCount(0, { timeout: 20_000 });
});

test("does not show a deleted server again on the way forward @mobile", async ({
  page,
  node,
  refusals,
}, { project }) => {
  const name = fresh("gone", project.name);
  const { id, path, projectPath } = await node.create(name);
  refusals.push({ method: "GET", path: `/v1/units/${id}`, status: 404 });
  await page.goto(projectPath);
  await page.locator(`main a[href="${path}"]`).first().click();
  await openTab(page, "Settings");
  await page.getByRole("button", { name: "Delete server" }).click();
  const remove = page.getByRole("alertdialog", { name: `Delete ${name}?` });
  await remove.getByRole("textbox").fill(name);
  // Slow enough that the read after the delete is still out when its page closes.
  await page.route(new RegExp(`/v1/units/[^/]+$`, "u"), async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    await route.continue();
  });
  await remove.getByRole("button", { name: `Delete ${name}` }).click();
  await expect(page).toHaveURL(projectPath);
  await page.goForward();
  await expect(page).not.toHaveURL(projectPath);
  await page.waitForTimeout(700);
  expect(await page.getByRole("button", { name: "Delete server" }).count()).toBe(0);
  await expect(page.getByRole("link", { name: "Go home" })).toBeVisible();
});

test("keeps up with a console that floods and finds a line in it @mobile", async ({
  page,
  node,
}) => {
  const { id, path } = await node.unit("survival");
  await page.goto(`${path}/console`);
  const log = page.getByRole("log", { name: "Console output" });
  await expect(log.locator("[data-seq]").first()).toBeVisible();
  const flood = Array.from({ length: 300 }, (_, index) =>
    node.call("POST", `/v1/units/${id}/console/commands`, { command: `say line ${index}` }),
  );
  await Promise.all(flood);
  const command = page.getByRole("textbox", { name: "Command" });
  await command.fill("say needle in the flood");
  await command.press("Enter");
  await expect(command).toHaveValue("");
  await expect(log.getByText("needle in the flood").first()).toBeVisible();

  await page.getByRole("button", { name: "Find in logs" }).click();
  const search = page.getByRole("textbox", { name: "Find in logs" });
  await search.fill("line 7");
  await search.press("Shift+Enter");
  await expect(log.locator('mark[aria-current="true"]')).toBeInViewport();
  await page.getByRole("button", { name: "Close search" }).click();
  await log.hover();
  await page.mouse.wheel(0, -2000);
  await page.getByRole("button", { name: "Jump to latest" }).click();
  await expect(log.getByText("needle in the flood").first()).toBeVisible();
});

test("edits and saves a file @mobile", async ({ page, node }, { project }) => {
  const { id, path } = await node.unit("survival");
  const content = `/v1/units/${id}/files/content?path=/data/${project.name}.yaml`;
  const headers = { origin: node.url, "content-type": "application/octet-stream", "if-match": "*" };
  await page.request.put(content, { data: "motd: hello\n", headers });

  await page.goto(`${path}/files`);
  await fileRow(page, `${project.name}.yaml`).click();
  const editor = page.getByRole("textbox", { name: /^Contents of/u });
  await expect(editor).toContainText("motd: hello");
  await editor.focus();
  await page.keyboard.type("# seasonal\n");
  const save = page.getByRole("button", { name: "Save", exact: true });
  await save.click();
  await expect(page.getByText(`${project.name}.yaml saved`)).toBeVisible();
  await expect
    .poll(async () => (await page.request.get(content)).text())
    .toBe("# seasonal\nmotd: hello\n");
});

test("keeps what someone types right before they close a step", async ({ page, node }) => {
  const slug = `hasty-${Date.now().toString(36)}`;
  const yaml = [
    `slug: ${slug}`,
    "name: Hasty",
    "kind: app",
    'runtime: { image: "alpine:3", user: { uid: 1000, gid: 1000 } }',
    "volumes:",
    "  - { name: data, target: /data }",
    "install:",
    "  - shell: { script: echo }",
    "",
  ].join("\n");
  const { id } = await node.call<{ id: string }>("POST", "/v1/recipes", {
    slug,
    name: "Hasty",
    yaml,
  });
  // Without motion, the step's editor goes away at once.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto(`/node/recipes/${id}`);
  await page.getByRole("button", { name: /^1\. /u }).click();
  const step = page.getByRole("dialog");
  await step.locator(".cm-line").first().click();
  await page.keyboard.press("End");
  // A busy page gets the click before it has worked through the keys.
  await step.getByRole("button", { name: "Done" }).evaluate(async (done: HTMLElement) => {
    for (const letter of " every letter") {
      document.execCommand("insertText", false, letter);
      await Promise.resolve();
      await Promise.resolve();
      const busy = performance.now() + 15;
      while (performance.now() < busy);
    }
    done.click();
  });
  await expect(step).toHaveCount(0);
  await page.getByRole("button", { name: "YAML", exact: true }).click();
  await expect(page.locator(".cm-content")).toContainText("echo every letter");
  await node.call("DELETE", `/v1/recipes/${id}`);
});

test("goes back to where a server was opened from @mobile", async ({ page, node }) => {
  const { path, projectPath } = await node.unit("loki");
  await page.goto(projectPath);
  const row = page.locator(`main a[href="${path}"]`).first();
  await row.scrollIntoViewIfNeeded();
  const viewport = page.locator('main [data-slot="scroll-area-viewport"]').first();
  const before = await viewport.evaluate((el) => el.scrollTop);
  await row.click();
  await expect(title(page)).toContainText("loki");
  if (isCompactViewport(page)) await page.getByRole("link", { name: /^Back to/u }).click();
  else await page.goBack();
  await expect(page).toHaveURL(projectPath);
  await expect.poll(() => viewport.evaluate((el) => el.scrollTop)).toBeCloseTo(before, 0);
});

test("asks someone signed out to sign in @mobile", async ({ browser, node }) => {
  const context = await browser.newContext({
    baseURL: node.url,
    storageState: { cookies: [], origins: [] },
  });
  const page = await context.newPage();
  await page.goto("/settings");
  await page.getByRole("textbox", { name: "Username" }).fill("admin");
  await page.getByLabel("Password").fill("alloco-fake-admin");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/settings/u);
  await expect(title(page)).toHaveText(/^(Settings|General)$/u);
  await context.close();
});
