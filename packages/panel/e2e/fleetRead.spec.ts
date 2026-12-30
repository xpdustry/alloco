import { expect } from "@playwright/test";

import { holdRoute, pathOf, test } from "./harness.ts";

test("Fleet starts with four reads and replays edits made before the stream opens @mobile", async ({
  page,
  node,
}) => {
  const reads: string[] = [];
  page.on("request", (request) => {
    const path = pathOf(request.url());
    if (path.startsWith("/api/")) reads.push(path);
  });
  const stream = await holdRoute(page, "**/api/events?**");
  const path = `/api/projects/${node.project}`;
  const rename = async (name: string) => {
    const { project } = await node.call<{ project: { revision: number } }>("GET", path);
    await node.call("PATCH", path, { name, revision: project.revision });
  };
  await page.goto("/");
  const main = page.getByRole("main");
  await expect(main.getByText("survival", { exact: true })).toBeVisible();
  await expect
    .poll(() => reads.toSorted())
    .toEqual([
      "/api/events",
      "/api/me",
      "/api/node",
      "/api/notifications",
      `/api/orgs/${node.org}/fleet`,
    ]);
  try {
    await rename("before-connect");
    stream();
    await expect(main.getByText("before-connect", { exact: true })).toBeVisible();
  } finally {
    stream();
    await rename("survival");
  }
});

test("Fleet catches a second edit during a slow refresh", async ({ page, node }) => {
  const path = `/api/units/${node.paper}`;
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
    "**/api/orgs/*/fleet",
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
