import { expect } from "@playwright/test";

import { isCompactViewport } from "../harness.ts";
import { probeLook, probeRhythm } from "../rhythm.ts";
import {
  assertCleanLayout,
  assertSurfaceConsistency,
  checkTaskSurface,
  waitUntilSettled,
} from "../visualHelpers.ts";
import { test } from "./harness.ts";
import { DIALOGS, screensOf } from "./screens.ts";

test.use({ contextOptions: { reducedMotion: "reduce" } });

/** `e2e/rhythm.spec.ts` checks a running server, a project's tabs, the recipes and the settings. */
const ELSEWHERE = /^(?:server|project|recipes|settings)\b/u;

test("keeps one rhythm on the fleet, stopped servers, builds and missing pages @mobile", async ({
  page,
  node,
  problems,
}) => {
  test.slow();
  const { width = 0, height = 0 } = page.viewportSize() ?? {};
  const screens = (await screensOf(node)).filter(([name]) => !ELSEWHERE.test(name));
  for (const [name, path] of screens) {
    await page.setViewportSize({ width, height });
    await page.goto(path);
    for (const each of isCompactViewport(page) ? [width, 360, 320] : [1920, 1024, 800]) {
      await page.setViewportSize({ width: each, height });
      await waitUntilSettled(page);
      const found = [...(await page.evaluate(probeRhythm)), ...(await page.evaluate(probeLook))];
      expect.soft(found, `${name} at ${each}px`).toEqual([]);
      await assertCleanLayout(page, `${name} at ${each}px`);
      await assertSurfaceConsistency(page, `${name} at ${each}px`);
    }
  }
  // The missing server is asked for on purpose.
  problems.splice(0, problems.length, ...problems.filter((each) => !each.includes("404")));
});

test("opens a form as a sheet on a phone and keeps each dialog on screen @mobile", async ({
  page,
  node,
}) => {
  const { path } = await node.unit("survival");
  for (const { tab, role, opener, open } of DIALOGS) {
    await page.goto(`${path}${tab}`);
    await open(page);
    if (role === "dialog") await checkTaskSurface(page.getByRole(role));
    else await expect(page.getByRole(role)).toBeInViewport({ ratio: 1 });
    await page.keyboard.press("Escape");
    await expect(page.getByRole(role)).toHaveCount(0);
    await expect(page.getByRole("button", { name: opener, exact: true })).toBeFocused();
  }
});

test("lines the figures of every recipe up, and sets its facts apart @mobile", async ({ page }) => {
  const { width = 0, height = 0 } = page.viewportSize() ?? {};
  await page.goto("/recipes");
  const rows = page.locator("[data-recipe]");
  await expect(rows.first()).toBeVisible();
  for (const each of isCompactViewport(page) ? [width, 360, 320] : [1920, 1440, 800]) {
    await page.setViewportSize({ width: each, height });
    await waitUntilSettled(page);
    const starts = await rows.evaluateAll((all) =>
      all.map((row) => {
        const left = row.getBoundingClientRect().left + row.clientLeft;
        return [...row.querySelectorAll("svg.lucide")]
          .filter((icon) => icon.closest("button, [data-recipe-icon]") === null)
          .map((icon) => Math.round(icon.getBoundingClientRect().left - left));
      }),
    );
    expect(starts.length).toBeGreaterThan(5);
    expect(starts[0]).toHaveLength(3);
    for (const one of starts) expect.soft(one, `at ${each}px`).toEqual(starts[0]);
  }
  if (isCompactViewport(page)) return;
  await page.setViewportSize({ width, height });
  const revision = rows.first().getByText(/^Revision \d+$/u);
  await expect(revision).toBeVisible();
  const between = revision.locator("xpath=following-sibling::*[1]");
  expect(await between.evaluate((el) => getComputedStyle(el, "::before").content)).toBe('"·"');
});
