import { expect } from "@playwright/test";

import { isCompactViewport } from "../harness.ts";
import { watchIdle } from "../idle.ts";
import { test } from "./harness.ts";

const WATCH_MS = 10_000;

test("keeps the fleet quiet while only readings arrive @mobile", async ({ page, node }) => {
  test.setTimeout(150_000);
  const idle = await watchIdle(page);
  const { projectPath } = await node.unit("survival");
  await page.goto(projectPath);
  await expect(page.getByRole("main")).toContainText("%");
  // A server that another test stops spins until it has exited, up to a minute later.
  await expect
    .poll(
      async () => {
        const { requests, endless } = await idle(() => page.waitForTimeout(2000));
        return { requests, endless };
      },
      { timeout: 120_000 },
    )
    .toEqual({ requests: 0, endless: [] });

  const did = await idle(() => page.waitForTimeout(WATCH_MS));
  test.info().annotations.push({ type: "idle", description: JSON.stringify(did) });
  expect.soft(did.endless, "animations that never end").toEqual([]);
  expect.soft(did.requests, "requests").toBeLessThanOrEqual(2);
  // Readings are folded every half second at most, however many servers report.
  expect.soft(did.batches, "DOM updates").toBeLessThanOrEqual(25);
  expect.soft(did.batches, "readings shown").toBeGreaterThanOrEqual(2);
});

test("reads at a bounded rate while events pour in @mobile", async ({ page, node }) => {
  test.setTimeout(60_000);
  const { id, path, projectPath } = await node.unit(
    isCompactViewport(page) ? "pvp-us" : "survival-eu",
  );
  const idle = await watchIdle(page);
  await page.goto(projectPath);
  await expect(page.locator(`main a[href="${path}"]`).first()).toBeVisible();
  await page.waitForTimeout(1000);

  const EDITS = 60;
  const started = Date.now();
  const did = await idle(async () => {
    for (let edit = 1; edit <= EDITS; edit += 1) {
      const { unit } = await node.call<{ unit: { revision: number } }>("GET", `/api/units/${id}`);
      await node.call("PATCH", `/api/units/${id}`, {
        name: `busy-${edit}`,
        revision: unit.revision,
      });
    }
    await expect(page.getByRole("main")).toContainText(`busy-${EDITS}`);
    await page.waitForTimeout(1000);
  });
  const seconds = (Date.now() - started) / 1000;
  const { unit } = await node.call<{ unit: { revision: number } }>("GET", `/api/units/${id}`);
  const name = isCompactViewport(page) ? "pvp-us" : "survival-eu";
  await node.call("PATCH", `/api/units/${id}`, { name, revision: unit.revision });
  test.info().annotations.push({ type: "idle", description: JSON.stringify({ ...did, seconds }) });
  // A refresh a second, of the few lists that the screen shows.
  expect(did.requests, "requests").toBeLessThanOrEqual(4 + Math.ceil(4 * seconds));
  expect(did.requests, "fewer reads than edits").toBeLessThan(EDITS);
});
