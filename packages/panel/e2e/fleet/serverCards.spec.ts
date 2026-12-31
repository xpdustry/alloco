import { expect } from "@playwright/test";

import { isCompactViewport } from "../harness.ts";
import { test } from "./harness.ts";

test.use({ actionTimeout: 5_000, contextOptions: { reducedMotion: "reduce" } });

test("shows the budget that deleting a running server frees @mobile", async ({ page, node }, {
  outputDir,
}) => {
  const { path } = await node.unit("survival-eu");
  await page.goto(`${path}/settings`);
  await page.getByRole("button", { name: /^Delete/u }).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog.getByText("Memory", { exact: true })).toBeVisible();
  await expect(dialog.getByText(/^-[\d.]+ [GM]iB$/u)).toBeVisible();
  await expect(dialog.getByText(/^New total: /u)).toHaveCount(2);
  await page.screenshot({ path: `${outputDir}/delete.png` });
});

test("deploys from the header, keeps a failed edit, and undoes a deploy @mobile", async ({
  page,
  node,
}, { outputDir }) => {
  // Its builds alone take over half of the usual 30 seconds.
  test.slow();
  const name = `web-${Date.now().toString(36)}`;
  const { id, path } = await node.createFromGit(name);
  const running = async () => {
    const { source } = await node.call<{ source: { current: { commit: string } } }>(
      "GET",
      `/api/units/${id}/source`,
    );
    return source.current.commit;
  };
  const shot = (step: string) => page.screenshot({ path: `${outputDir}/${step}.png` });
  const power = page.getByRole("button", { name: `Power actions, ${name}` });
  const inHeader = async (label: string | RegExp) => {
    if (isCompactViewport(page)) await power.click();
    return page.getByRole("button", { name: label });
  };
  const first = await running();
  await page.goto(`${path}/settings`);
  const dockerfile = page.getByLabel("Dockerfile", { exact: true });
  const save = page.getByRole("button", { name: "Build and deploy" });
  await expect(page.getByLabel("Build folder")).toBeVisible();

  await dockerfile.fill("web.broken.Dockerfile");
  await expect(save).toBeVisible();
  await expect(await inHeader("Deploy latest")).toBeDisabled();
  await shot("unsaved");
  if (isCompactViewport(page)) await page.keyboard.press("Escape");
  await save.click();
  await expect(page.getByText(`Could not deploy ${name}`).first()).toBeVisible();
  await expect(dockerfile).toHaveValue("web.broken.Dockerfile");
  await page.getByRole("button", { name: "Discard" }).click();
  await page.goto(path);
  await expect(page.getByText(`Nothing changed on ${name}.`)).toBeVisible();
  await page.getByRole("button", { name: "Show log" }).click();
  await expect(page.getByRole("dialog").getByText("npm error code ERESOLVE")).toBeVisible();
  await shot("failed");
  await page.keyboard.press("Escape");
  expect(await running()).toBe(first);

  await page.goto(`${path}/settings`);
  await dockerfile.fill("web.slow.Dockerfile");
  await save.click();
  await expect(save).toHaveCount(0);
  await expect.poll(running, { timeout: 15_000 }).not.toBe(first);
  await expect(dockerfile).toHaveValue("web.slow.Dockerfile");
  const second = await running();

  await page.goto(path);
  await (await inHeader("Deploy latest")).click();
  await (await inHeader("Building…")).click();
  await expect(page.getByRole("dialog").getByText("RUN npm ci")).toBeVisible();
  await shot("building");
  await page.keyboard.press("Escape");
  await expect.poll(running, { timeout: 15_000 }).not.toBe(second);

  await expect(page.getByText(`Previous: main (${second.slice(0, 7)})`)).toBeVisible();
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect.poll(running).toBe(second);
  await expect(page.getByRole("button", { name: "Undo", exact: true })).toHaveCount(0);
  await shot("undone");
});

test("keeps a long copied value's tooltip, and the page, inside the screen @mobile @firefox", async ({
  page,
  node,
}) => {
  const { path } = await node.unit("survival-eu");
  await page.goto(path);
  const digest = page.getByRole("button", { name: "Copy image digest" });
  const tip = page.locator('[style*="--transform-origin"] > [data-open]');
  await expect(digest).toBeVisible();
  await page.keyboard.press("Shift");
  await digest.focus();
  await expect(tip).toBeVisible();
  const spill = await tip.evaluate((popup) => {
    const { right } = popup.getBoundingClientRect();
    return Math.max(
      ...[...popup.querySelectorAll("*")].map((each) => each.getBoundingClientRect().right - right),
    );
  });
  expect(spill).toBeLessThanOrEqual(0.5);
  const width = await page.evaluate(() => ({
    wide: document.documentElement.scrollWidth,
    screen: document.documentElement.clientWidth,
  }));
  expect(width.wide).toBeLessThanOrEqual(width.screen);
});

test("moves a server to a Dockerfile of its own, and keeps a broken one to fix @mobile", async ({
  page,
  node,
}, { outputDir }) => {
  const name = `own-${Date.now().toString(36)}`;
  const { id, path } = await node.createFromGit(name);
  const source = async () =>
    (await node.call<{ source: { source: object } }>("GET", `/api/units/${id}/source`)).source
      .source;
  const shot = (step: string) => page.screenshot({ path: `${outputDir}/${step}.png` });
  await page.goto(`${path}/settings`);
  await page.getByRole("button", { name: "Dockerfile", exact: true }).click();
  const editor = page.getByRole("textbox", { name: "Dockerfile" });
  const save = page.getByRole("button", { name: "Build and deploy" });
  await expect(editor).toBeVisible();

  const broken = "FROM nginx:1.29\nCOPY web.broken.conf /etc/nginx/nginx.conf";
  await editor.fill(broken);
  await shot("edited");
  await save.click();
  await expect(page.getByText(`Could not deploy ${name}`).first()).toBeVisible();
  await expect(editor).toContainText("web.broken.conf");
  expect(await source()).toMatchObject({ kind: "git" });

  const fixed = "FROM nginx:1.29\nRUN nginx -t";
  // The editor puts its own cursor back on focus, so `fill` can add to the text instead.
  await editor.press("ControlOrMeta+a");
  await page.keyboard.insertText(fixed);
  await expect(editor).not.toContainText("web.broken.conf");
  await save.click();
  await expect(save).toHaveCount(0);
  await expect.poll(source).toEqual({ kind: "dockerfile", dockerfileContent: fixed });
  await expect(editor).toContainText("RUN nginx -t");
  await shot("saved");

  await page.goto(path);
  await expect(page.getByText("nginx:1.29")).toBeVisible();
  if (isCompactViewport(page)) {
    await page.getByRole("button", { name: `Power actions, ${name}` }).click();
  }
  await expect(page.getByRole("button", { name: "Rebuild" })).toBeVisible();
  await shot("overview");
});
