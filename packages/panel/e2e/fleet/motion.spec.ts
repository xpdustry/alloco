import { expect, type Locator, type Page } from "@playwright/test";

import { motionOf } from "../motion.ts";
import { stepsAnimations } from "../steps.ts";
import { waitUntilSettled } from "../visualHelpers.ts";
import { test } from "./harness.ts";
import { DIALOGS, openMenu } from "./screens.ts";

test.beforeEach(({ page }) => stepsAnimations(page));

const shown = async (dialog: Locator) => {
  await expect(dialog).toBeVisible();
  await dialog.evaluate((each) => Promise.all(each.getAnimations().map((a) => a.finished)));
};

const watchSurface = (page: Page) =>
  page.evaluate(() => {
    const seen: Array<string> = [];
    Object.assign(globalThis, { seen });
    const surface = '[data-slot="dialog-content"], [data-slot="sheet-content"]';
    const stateOf = (each: Element | null) => {
      if (each === null) return "gone";
      if (each.getAnimations().some(({ playState }) => playState === "running")) return "moving";
      const { top } = each.getBoundingClientRect();
      return Number(getComputedStyle(each).opacity) < 0.05 || top >= innerHeight - 1
        ? "gone"
        : "in place";
    };
    const look = () => {
      const now = stateOf(document.querySelector(surface));
      if (now !== seen.at(-1)) seen.push(now);
      requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  });

const seenOf = (page: Page) =>
  page.evaluate(() => (globalThis as unknown as { seen: ReadonlyArray<string> }).seen);

for (const motion of ["no-preference", "reduce"] as const) {
  test.describe(motion === "reduce" ? "with reduced motion" : "in motion", () => {
    test.use({ contextOptions: { reducedMotion: motion } });

    test("folds the advanced fields calmly @mobile", async ({ page, node }) => {
      const { path } = await node.unit("survival");
      await page.goto(`${path}/settings`);
      await page.getByRole("button", { name: "Edit process" }).click();
      const dialog = page.getByRole("dialog");
      await shown(dialog);
      await waitUntilSettled(page);
      const trigger = dialog.getByRole("button", { name: "Advanced" });
      const opening = await motionOf(trigger);
      expect.soft(opening.issues, `opening ${opening.path.map(Math.round).join(" ")}`).toEqual([]);
      expect(Math.abs(opening.travelled)).toBeGreaterThan(4);
      const closing = await motionOf(trigger);
      expect.soft(closing.issues, `closing ${closing.path.map(Math.round).join(" ")}`).toEqual([]);
      expect(opening.travelled + closing.travelled).toBeCloseTo(0);
    });

    for (const { name, tab, role, open } of DIALOGS) {
      test(`brings the ${name} dialog in and out @mobile`, async ({ page, node }) => {
        const { path } = await node.unit("survival");
        await page.goto(`${path}${tab}`);
        await waitUntilSettled(page);
        await watchSurface(page);
        await open(page);
        await shown(page.getByRole(role));
        await expect.poll(async () => (await seenOf(page)).at(-1)).toBe("in place");
        await page.keyboard.press("Escape");
        await expect(page.getByRole(role)).toHaveCount(0);
        await expect.poll(async () => (await seenOf(page)).at(-1)).toBe("gone");
        const seen = await seenOf(page);
        if (motion === "reduce") expect(seen).toEqual(["gone", "in place", "gone"]);
        else expect(seen).toEqual(["gone", "moving", "in place", "moving", "gone"]);
      });
    }

    test("keeps a dialog's top and width while a refusal shows in it", async ({
      page,
      node,
      problems,
    }) => {
      const { id, path } = await node.unit("survival");
      await page.route(`**/api/units/${id}`, (route) =>
        route.request().method() === "PATCH" ? route.abort() : route.continue(),
      );
      await page.goto(path);
      await openMenu(page);
      await page.getByRole("menuitem", { name: "Rename" }).click();
      const dialog = page.getByRole("dialog");
      await shown(dialog);
      await dialog.getByRole("textbox", { name: "Name" }).fill("refused");
      const { issues } = await motionOf(dialog.getByRole("button", { name: "Rename" }), "dialog");
      await expect(dialog.getByRole("alert")).toContainText("The change may have been made.");
      expect(issues).toEqual([]);
      // The rename is cut off on purpose.
      problems.splice(
        0,
        problems.length,
        ...problems.filter((each) => !each.includes("ERR_FAILED")),
      );
    });
  });
}
