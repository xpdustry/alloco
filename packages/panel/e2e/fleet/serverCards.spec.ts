import { expect } from "@playwright/test";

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

test("rebuilds the build a server runs and links to the builds @mobile", async ({ page, node }, {
  outputDir,
}) => {
  const { id, path, projectId } = await node.unit("survival-eu");
  const build = {
    id: "bld_01j0qp00000000000000000001",
    projectId,
    repository: "https://github.com/acme/demo",
    ref: "main",
    context: ".",
    dockerfile: "Dockerfile",
    args: {},
    commit: null,
    integrationId: null,
    imageId: null,
    imageBytes: null,
    imageAvailable: true,
    state: "succeeded",
    error: null,
    operationId: "op_01j0qp00000000000000000001",
    actor: "system",
    createdAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
  };
  await page.route(`**/v1/units/${id}`, async (route) => {
    const response = await route.fetch();
    const { unit, ...rest } = await response.json();
    const { config } = unit;
    await route.fulfill({
      response,
      json: {
        ...rest,
        unit: {
          ...unit,
          recipeId: null,
          config: {
            ...config,
            pinnedRecipeRevisionId: null,
            process: { ...config.process, buildId: build.id },
          },
        },
      },
    });
  });
  await page.route(`**/v1/builds/${build.id}`, (route) =>
    route.fulfill({ json: { cursor: "1:1", build } }),
  );
  const started: Array<unknown> = [];
  await page.route(`**/v1/projects/${projectId}/builds`, (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    started.push(route.request().postDataJSON());
    return route.fulfill({
      status: 202,
      json: { buildId: build.id, operationId: build.operationId },
    });
  });
  await page.goto(path);
  const rebuild = page.getByRole("button", { name: "Rebuild" });
  await rebuild.scrollIntoViewIfNeeded();
  await rebuild.click();
  const link = page.getByRole("link", { name: "View builds" });
  await expect(link).toBeVisible();
  expect(started).toEqual([
    { repository: build.repository, ref: "main", context: ".", dockerfile: "Dockerfile" },
  ]);
  await page.screenshot({ path: `${outputDir}/rebuild.png` });
  await link.click();
  await expect(page).toHaveURL(/\/projects\/[^/]+\/builds/u);
  await expect(link).toHaveCount(0);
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
