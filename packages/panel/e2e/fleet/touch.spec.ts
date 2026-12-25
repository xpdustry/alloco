import { expect, type Page } from "@playwright/test";

import { checkCompactControls } from "../compact.ts";
import { probeTouch } from "../touch.ts";
import { waitUntilSettled } from "../visualHelpers.ts";
import { test } from "./harness.ts";
import { DIALOGS, fileRow, openMenu, screensOf } from "./screens.ts";

test.use({ contextOptions: { reducedMotion: "reduce" } });

const expectNoMisses = async (page: Page, what: string, within?: string) => {
  const { targets, misses } = await probeTouch(page, within === undefined ? {} : { within });
  expect.soft(misses, what).toEqual([]);
  expect.soft(targets.main + targets.chrome + targets.sidebar, what).toBeGreaterThan(0);
};

test("gives every screen 44px targets @phone", async ({ page, node, problems }) => {
  test.slow();
  await page.goto("/");
  expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
  for (const [name, path] of await screensOf(node)) {
    await page.goto(path);
    await expect(page.locator("main").locator("button, a, input").first()).toBeVisible();
    await waitUntilSettled(page);
    await checkCompactControls(page);
    await expectNoMisses(page, name);
  }
  // The missing server is asked for on purpose.
  problems.splice(0, problems.length, ...problems.filter((each) => !each.includes("404")));
});

test("gives an open menu, the sheets and an open file 44px targets @phone", async ({
  page,
  node,
}) => {
  const { path } = await node.unit("survival");
  await page.goto(path);
  await openMenu(page);
  await expectNoMisses(page, "menu", "[role=menu]");
  await page.keyboard.press("Escape");
  for (const { name, tab, role, open } of DIALOGS) {
    await page.goto(`${path}${tab}`);
    await open(page);
    await expect(page.getByRole(role)).toBeInViewport({ ratio: 1 });
    await expectNoMisses(page, name, `[role=${role}]`);
    await page.keyboard.press("Escape");
    await expect(page.getByRole(role)).toHaveCount(0);
  }
  await page.goto(`${path}/files`);
  await fileRow(page, "config").click();
  await waitUntilSettled(page);
  await expectNoMisses(page, "folder");
});
