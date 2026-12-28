import { expect } from "@playwright/test";

import { holdRoute, patchJson, pathOf, test } from "./harness.ts";

test("Fleet reads one snapshot and catches up when the event stream opens @mobile", async ({
  page,
  node,
}) => {
  const reads: string[] = [];
  page.on("request", (request) => reads.push(pathOf(request.url())));
  const stream = await holdRoute(page, "**/v1/events?**");
  const fleet = `/v1/orgs/${node.org}/fleet`;
  await patchJson<{ projects: Array<{ project: { name: string } }> }>(
    page,
    `**${fleet}`,
    ({ projects }) => {
      for (const { project } of projects)
        if (project.name === "survival") project.name = "before-connect";
    },
    { times: 1 },
  );
  await page.goto("/");
  const main = page.getByRole("main");
  await expect(main.getByText("before-connect", { exact: true })).toBeVisible();
  expect(reads.filter((path) => path === fleet)).toHaveLength(1);
  expect(reads.filter((path) => /\/(projects|units|recipes)$/u.test(path))).toEqual([]);
  stream();
  await expect(main.getByText("survival", { exact: true })).toBeVisible();
});

test("Fleet catches a second edit during a slow refresh", async ({ page, node }) => {
  const path = `/v1/units/${node.paper}`;
  const rename = async (name: string) => {
    const { unit } = await node.call<{ unit: { revision: number } }>("GET", path);
    await node.call("PATCH", path, { name, revision: unit.revision });
  };
  await page.goto("/");
  const main = page.getByRole("main");
  await expect(main.getByRole("link", { name: /^paper, /u })).toBeVisible();
  const slow = Promise.withResolvers<void>();
  const captured = Promise.withResolvers<void>();
  await page.route(
    "**/v1/orgs/*/fleet",
    async (route) => {
      const response = await route.fetch();
      captured.resolve();
      await slow.promise;
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  try {
    await rename("first-name");
    await captured.promise;
    await rename("last-name");
    slow.resolve();
    await expect(main.getByRole("link", { name: /^last-name, /u })).toBeVisible();
  } finally {
    slow.resolve();
    await rename("paper");
  }
  await expect(main.getByRole("link", { name: /^paper, /u })).toBeVisible();
});
