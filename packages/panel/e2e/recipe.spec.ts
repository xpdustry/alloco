/**
 * Editing a recipe and reading a run's saved logs, at desktop and phone widths: problems tied to
 * the field they describe, focus that stays put, and the side sheet logs read in.
 */
import { expect } from "@playwright/test";

import type { components } from "../src/api/schema.d.ts";
import { checkTaskSurface, test } from "./visualHelpers.ts";

test("ties a YAML problem to the editor, keeps focus through Reset, and validates Edit details @phone", async ({
  page,
  node,
}) => {
  await page.goto(`/node/recipes/${node.recipe}?tab=yaml`);
  const editor = page.getByRole("textbox", { name: /^YAML of / });
  await expect(editor).toBeVisible();
  await editor.click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type("\n\tbad: [");
  const problem = page.getByRole("alert");
  await expect(problem).toContainText("uses a tab for indentation");
  await expect(editor).toHaveAccessibleDescription(/uses a tab for indentation/u);
  await expect(page.getByRole("button", { name: "Save", exact: true })).toBeDisabled();

  await page.getByRole("button", { name: "Reset", exact: true }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Discard changes" }).click();
  await expect(problem).toHaveCount(0);
  await expect(editor).not.toHaveAttribute("aria-describedby");
  await expect(editor).toBeFocused();

  await page.getByRole("button", { name: /^Actions for / }).click();
  await page.getByRole("menuitem", { name: "Edit details" }).click();
  const dialog = page.getByRole("dialog", { name: /^Edit / });
  await checkTaskSurface(dialog);
  const name = dialog.getByRole("textbox", { name: "Name" });
  await name.fill(" ");
  await expect(name).toHaveAttribute("aria-invalid", "true");
  await expect(name).toHaveAccessibleDescription("Enter a name for this recipe.");
  const groups = dialog.getByRole("textbox", { name: "Share groups" });
  await groups.fill("games");
  await expect(groups).toHaveAttribute("aria-invalid", "true");
  await expect(dialog.getByRole("button", { name: "Save details" })).toBeDisabled();
});

const RUN: components["schemas"]["UnitRun"] = {
  id: "run_01j0qp00000000000000000003",
  startedAt: new Date(Date.now() - 1_900_000).toISOString(),
  exitedAt: new Date(Date.now() - 1_400_000).toISOString(),
  exitCode: 1,
  cause: "crash",
  hasLogs: true,
};

test("reads a run's saved logs in the side sheet, focused on the sheet @mobile", async ({
  page,
  node,
}) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.route(`**/v1/units/${node.server}/runs*`, (route) =>
    route.fulfill({ json: { cursor: "1:1", runs: [RUN], nextBefore: null } }),
  );
  await page.route(`**/v1/units/${node.server}/runs/${RUN.id}/logs*`, (route) =>
    route.fulfill({
      json: {
        lines: Array.from({ length: 200 }, (_, index) => ({
          seq: index + 1,
          at: RUN.startedAt,
          stream: "stdout",
          text: `[${index}] ${index === 7 ? "x".repeat(400) : "Player joined the game"}`,
        })),
        truncated: true,
        available: true,
      } satisfies components["schemas"]["RunLogs"],
    }),
  );
  await page.goto(`${node.serverPath}/history`);
  await page.getByRole("button", { name: "Runs" }).click();
  const logs = page
    .getByRole("list", { name: "Run history" })
    .getByRole("button", { name: "Logs", exact: true });
  await logs.click();
  const sheet = page.getByRole("dialog", { name: "Run logs Crashed" });
  // The sheet takes focus, not Find: its tooltip would take the first Escape.
  await expect(sheet).toBeFocused();
  await expect(sheet).toHaveAccessibleDescription(/ended .+\. Exit code 1\.$/u);
  await expect(sheet.getByText("Showing the last 200 lines.", { exact: false })).toBeVisible();
  await expect(sheet.getByRole("log", { name: "Run output" })).toContainText("[199]");
  const box = await sheet.boundingBox();
  const width = page.viewportSize()?.width ?? 0;
  expect(await sheet.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
  if (width < 640) expect(box?.width).toBeGreaterThanOrEqual(width - 1);
  // A blank log during the exit is visible even though focus returns correctly.
  await sheet.evaluate((el) => {
    el.addEventListener("transitionrun", (event) => {
      if (
        event.target === el &&
        el.hasAttribute("data-ending-style") &&
        el.querySelector('[role="log"]')
      )
        document.body.dataset["logExit"] = "visible";
    });
  });
  await page.keyboard.press("Escape");
  await expect(page.locator("body")).toHaveAttribute("data-log-exit", "visible");
  await expect(sheet).toHaveCount(0);
  await expect(logs).toBeFocused();
});
