import { expect, type Locator, type Page } from "@playwright/test";

import { boxOf, setSimulatedKeyboardHeight } from "./harness.ts";
import { checkTaskSurface, test } from "./visualHelpers.ts";
import type { Schemas } from "./wire.ts";

/**
 * `effect/ui/kit` moves focus into a popup in an animation frame. Keys sent before that frame go to
 * the wrong field.
 */
const tabTo = async (page: Page, target: Locator, limit = 60) => {
  await page.evaluate(
    () => new Promise((painted) => requestAnimationFrame(() => requestAnimationFrame(painted))),
  );
  for (let pressed = 0; pressed < limit; pressed += 1) {
    if (await target.evaluate((element) => element === document.activeElement)) return;
    await page.keyboard.press("Tab");
  }
  await expect(target).toBeFocused();
};

test("creates a recipe with the keyboard alone, with problems named on their rows", async ({
  page,
}, testInfo) => {
  // Recipe names are unique on the worker's node: a repeated run makes its own.
  const name = `Keyboard world ${testInfo.repeatEachIndex}`;
  await page.goto("/recipes");
  await tabTo(page, page.getByRole("button", { name: "New recipe" }));
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/node\/recipes\/new$/u);

  const about = page.getByRole("button", { name: /^Name/u });
  await tabTo(page, about);
  await page.keyboard.press("Enter");
  const sheet = page.getByRole("dialog", { name: "About" });
  await expect(sheet.getByRole("textbox", { name: "Name" })).toBeFocused();
  await page.keyboard.type(name);
  await page.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0);
  await expect(about).toBeFocused();
  await expect(about).toHaveAccessibleName(/Keyboard world/u);

  await tabTo(page, page.getByRole("button", { name: /^Add a variable/u }));
  await page.keyboard.press("Enter");
  const variable = page.getByRole("dialog", { name: "Variable NEW_VARIABLE" });
  await expect(variable.getByRole("textbox", { name: "Name" })).toBeFocused();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("WORLD_SIZE");
  await page.keyboard.press("Enter");
  const renamed = page.getByRole("dialog", { name: "Variable WORLD_SIZE" });
  await tabTo(page, renamed.getByRole("textbox", { name: "Help" }));
  await page.keyboard.type("How wide the world is.");
  await page.keyboard.press("Escape");
  await expect(renamed).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^WORLD_SIZE How wide/u })).toBeFocused();

  await tabTo(page, page.getByRole("button", { name: /^Add a step/u }));
  await page.keyboard.press("Enter");
  await tabTo(page, page.getByRole("button", { name: "Shell script" }));
  await page.keyboard.press("Enter");
  const step = page.getByRole("dialog", { name: "Step 1" });
  await tabTo(page, step.getByRole("textbox", { name: "Script of Step 1" }));
  await page.keyboard.type("echo hello > hello.txt");
  // Escape leaves the script, then closes the sheet: neither drops the draft.
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(step).toHaveCount(0);
  const install = page.getByRole("button", { name: /^1\. Step 1/u });
  await expect(install).toBeFocused();

  // The review names what the form and the node find; closing it returns focus where it was.
  await page.keyboard.press("ControlOrMeta+s");
  const review = page.getByRole("dialog", { name: "Not ready to save" });
  await expect(review).toContainText("ImageFill this in.");
  await page.keyboard.press("Escape");
  await expect(install).toBeFocused();
  await expect(page.getByRole("button", { name: /^Container .*Fill this in\./u })).toBeVisible();

  // Show opens the field's sheet and focuses the field; closing it lands on the field's row.
  await page.keyboard.press("ControlOrMeta+s");
  await tabTo(page, review.getByRole("button", { name: "Show Image" }));
  await page.keyboard.press("Enter");
  await expect(page.getByRole("textbox", { name: "Image" })).toBeFocused();
  await page.keyboard.type("alpine:3");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: /^Container alpine:3/u })).toBeFocused();

  // Then the node checks what needs the whole recipe: install steps need a volume.
  const needsVolume = page.getByText(
    "Install steps run in a volume. Add one under Ports and storage.",
  );
  await expect(needsVolume).toBeVisible();
  await tabTo(page, page.getByRole("button", { name: "Add volume" }));
  await page.keyboard.press("Enter");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: /^Volume \/data/u })).toBeFocused();
  await expect(needsVolume).toHaveCount(0);

  await page.keyboard.press("ControlOrMeta+s");
  const ready = page.getByRole("dialog", { name: "Review the recipe" });
  await expect(ready).toContainText("1 variable, 0 ports, 1 volume, 1 install step");
  await tabTo(page, ready.getByRole("button", { name: "Create recipe" }));
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/node\/recipes\/rcp_/u);
  await expect(page.getByRole("heading", { name })).toBeVisible();
});

test("keeps a draft typed in the YAML until it parses, and says where it does not @phone", async ({
  page,
  node,
}) => {
  await page.goto(`/node/recipes/${node.recipe}`);
  await page.getByRole("button", { name: "YAML", exact: true }).click();
  const editor = page.getByRole("textbox", { name: /^YAML of / });
  await editor.click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type("\n\tbad: [");
  const problem = page.getByRole("alert");
  await expect(problem).toContainText(/^Line \d+: Indent with spaces, not tabs\./u);
  await expect(editor).toHaveAccessibleDescription(/Indent with spaces/u);
  await expect(page.getByRole("button", { name: "Form", exact: true })).toBeDisabled();

  await page.getByRole("button", { name: "Discard", exact: true }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Discard changes" }).click();
  await expect(problem).toHaveCount(0);
  await page.getByRole("button", { name: "Form", exact: true }).click();

  // A phone edits in a bottom sheet that keeps its fields 44 px tall.
  await page.getByRole("button", { name: /^Resources/u }).click();
  const sheet = page.getByRole("dialog", { name: "Resources" });
  await checkTaskSurface(sheet);
  const processes = sheet.getByRole("textbox", { name: "Processes" });
  expect((await processes.boundingBox())?.height).toBeGreaterThanOrEqual(44);
  await processes.fill("300");
  await sheet.getByRole("button", { name: "Done" }).click();
  await page.getByRole("button", { name: "Review and save" }).click();
  const review = page.getByRole("dialog", { name: "Review changes" });
  await expect(review.getByRole("list", { name: "Changes" })).toContainText(
    /Processes.*Added 300/u,
  );

  // A phone's sheet leaves "Keep editing" to its ×.
  await expect(review.getByRole("button", { name: "Keep editing" })).toHaveCount(0);
  await review.getByRole("button", { name: "Close", exact: true }).click();
  await page.getByRole("button", { name: /^Actions for / }).click();
  await page.getByRole("menuitem", { name: "Edit details" }).click();
  const dialog = page.getByRole("dialog", { name: /^Edit / });
  await checkTaskSurface(dialog);
  const name = dialog.getByRole("textbox", { name: "Name", exact: true });
  await name.fill(" ");
  await expect(name).toHaveAttribute("aria-invalid", "true");
  await expect(name).toHaveAccessibleDescription("Enter a name for this recipe.");
});

/** Written by hand: CRLF, odd spacing, comments, a flow map and a script indented ten spaces. */
const HAND_WRITTEN = [
  "# Written by hand.",
  "slug: hand-written-e2e",
  "name:   Hand written   # spaced",
  "kind: app",
  'runtime: {image: "alpine:3", user: {uid: 1000, gid: 1000}}',
  "volumes:",
  "  - { name: data, target: /data }",
  "install:",
  "  - shell:",
  "      script: |",
  "          echo step 0",
  "          echo step 1",
  "",
].join("\r\n");

/** What the form writes for HAND_WRITTEN with its first script line replaced: the top comment, CRLF. */
const HAND_REWRITTEN = [
  "# Written by hand.",
  "slug: hand-written-e2e",
  "name: Hand written",
  "kind: app",
  "runtime:",
  "  image: alpine:3",
  "  user: { uid: 1000, gid: 1000 }",
  "volumes:",
  "  - { name: data, target: /data }",
  "install:",
  "  - shell:",
  "      script: |",
  "        echo replacement",
  "        echo step 1",
  "",
].join("\r\n");

test("saves the text the review showed, written again by the form, through the node and a reload", async ({
  page,
  node,
}) => {
  const made = await node.call<{ readonly id: string }>("POST", "/api/recipes", {
    slug: "hand-written-e2e",
    name: "Hand written",
    yaml: HAND_WRITTEN,
  });
  try {
    await page.goto(`/node/recipes/${made.id}`);
    await page.getByRole("button", { name: /^1\. /u }).click();
    const sheet = page.getByRole("dialog");
    await sheet.locator(".cm-line", { hasText: "echo step 0" }).click();
    await page.keyboard.press("Home");
    await page.keyboard.press("Shift+End");
    await page.keyboard.type("echo replacement");
    await sheet.getByRole("button", { name: "Done" }).click();
    await page.getByRole("button", { name: "Review and save" }).click();
    const review = page.getByRole("dialog", { name: "Review changes" });
    await expect(review.getByLabel("Changes")).toContainText("1 line added, 1 removed");
    await review.getByRole("button", { name: /^The YAML: \d+ added, \d+ removed$/u }).click();
    await review.getByRole("button", { name: /^Save revision 2$/u }).click();
    await expect(review).toBeHidden();
    const { recipe } = await node.call<{ recipe: { latestRevision: { yaml: string } } }>(
      "GET",
      `/api/recipes/${made.id}`,
    );
    // Written again in the form's style: the comment at the top and the CRLF stay.
    expect(recipe.latestRevision.yaml).toBe(HAND_REWRITTEN);
    await page.reload();
    await page.getByRole("button", { name: "YAML", exact: true }).click();
    await expect(page.locator(".cm-content")).toContainText("echo replacement");
    await expect(page.locator(".cm-content")).not.toContainText("echo step 0");
  } finally {
    await node.call("DELETE", `/api/recipes/${made.id}`);
  }
});

const LINES = `slug: lines-e2e
name: Lines
kind: app
runtime: {image: "alpine:3", user: {uid: 1000, gid: 1000}}
variables:
  MESSAGE:
    default: |- # keep lines
      part one
      part two
  MODE:
    type: choice
    options: [easy, "hard, really"]
  ODD:
    type: choice
    options: ["a\\nb", c]
`;

test("adds to a default of two lines and to a list of options through the form, keeping the old values", async ({
  page,
  node,
}) => {
  const made = await node.call<{ readonly id: string }>("POST", "/api/recipes", {
    slug: "lines-e2e",
    name: "Lines",
    yaml: LINES,
  });
  try {
    await page.goto(`/node/recipes/${made.id}`);
    const sheet = page.getByRole("dialog");
    await page.getByRole("button", { name: /^MESSAGE/u }).click();
    const message = sheet.getByRole("textbox", { name: "Default" });
    await expect(message).toHaveValue("part one\npart two");
    await message.press("ControlOrMeta+End");
    await message.pressSequentially("!");
    await sheet.getByRole("button", { name: "Done" }).click();
    await page.getByRole("button", { name: /^MODE/u }).click();
    await sheet.getByRole("button", { name: "Add option" }).click();
    await page.keyboard.type("d");
    await sheet.getByRole("button", { name: "Done" }).click();
    // An option of two lines cannot be one row of the list: the YAML keeps it.
    await page.getByRole("button", { name: /^ODD/u }).click();
    await expect(
      sheet.locator('[data-path="variables.ODD.options"]').getByText(/An option here spans lines/u),
    ).toBeVisible();
    await expect(sheet.getByRole("list", { name: "Options" })).toHaveCount(0);
    await sheet.getByRole("button", { name: "Done" }).click();
    await page.getByRole("button", { name: "Review and save" }).click();
    const review = page.getByRole("dialog", { name: "Review changes" });
    await review.getByRole("button", { name: /^Save revision 2$/u }).click();
    await expect(review).toBeHidden();
    const { recipe } = await node.call<{ recipe: { latestRevision: { yaml: string } } }>(
      "GET",
      `/api/recipes/${made.id}`,
    );
    expect(recipe.latestRevision.yaml).toBe(`slug: lines-e2e
name: Lines
kind: app
runtime:
  image: alpine:3
  user: { uid: 1000, gid: 1000 }
variables:
  MESSAGE:
    default: |-
      part one
      part two!
  MODE:
    type: choice
    options: [ easy, "hard, really", d ]
  ODD:
    type: choice
    options:
      - |-
        a
        b
      - c
`);
    await page.reload();
    await page.getByRole("button", { name: /^MESSAGE/u }).click();
    await expect(sheet.getByRole("textbox", { name: "Default" })).toHaveValue(
      "part one\npart two!",
    );
    await sheet.getByRole("button", { name: "Done" }).click();
    await page.getByRole("button", { name: /^MODE/u }).click();
    for (const [index, option] of ["easy", "hard, really", "d"].entries()) {
      await expect(
        sheet.getByRole("textbox", { name: `Option ${index + 1}`, exact: true }),
      ).toHaveValue(option);
    }
  } finally {
    await node.call("DELETE", `/api/recipes/${made.id}`);
  }
});

const SET_APART = `slug: set-apart-e2e
name: Set apart
kind: app
runtime: {image: "alpine:3", user: {uid: 1000, gid: 1000}}
volumes: [{name: data, target: /data}]
install:
  - shell:
      script:
        # setup
        |
          echo first
`;

test("takes what was typed in a script set apart by a comment", async ({ page, node }) => {
  const made = await node.call<{ readonly id: string }>("POST", "/api/recipes", {
    slug: "set-apart-e2e",
    name: "Set apart",
    yaml: SET_APART,
  });
  try {
    await page.goto(`/node/recipes/${made.id}`);
    await page.getByRole("button", { name: /^1\. /u }).click();
    const sheet = page.getByRole("dialog");
    const code = sheet.locator(".cm-content");
    await code.click();
    await page.keyboard.press("ControlOrMeta+Home");
    await page.keyboard.press("End");
    await page.keyboard.type("!");
    await expect(code).toHaveText("echo first!");
    await sheet.getByRole("textbox", { name: "Name" }).fill("Real setup");
    await expect(code).toHaveText("echo first!");
    await sheet.getByRole("button", { name: "Done" }).click();
    await page.getByRole("button", { name: /^1\. /u }).click();
    await expect(sheet.locator(".cm-content")).toHaveText("echo first!");
    await sheet.getByRole("button", { name: "Done" }).click();
    await page.getByRole("button", { name: "YAML", exact: true }).click();
    // The page's editor, not the closing sheet's.
    const main = page.getByRole("main");
    await expect(main.getByText("Only the comment at the top is kept.")).toBeVisible();
    await expect(main.locator(".cm-content")).toContainText("echo first!");
    await expect(main.locator(".cm-content")).not.toContainText("# setup");
  } finally {
    await node.call("DELETE", `/api/recipes/${made.id}`);
  }
});

test("saves a server as a recipe, with what was left out", async ({ page, node }) => {
  await page.goto(node.serverPath);
  await page.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "Save as recipe" }).click();
  await expect(page).toHaveURL(/\/node\/recipes\/new\?from=/u);
  await expect(page.getByText("Anyone who can use the recipe can read its YAML")).toBeVisible();
  await page.getByRole("button", { name: /left out$/u }).click();
  await expect(page.getByText(/^Host port 25565 of 25565\/tcp/u)).toBeVisible();
  await expect(page.getByRole("button", { name: /^Container/u })).toBeVisible();
});

test("shows a recipe read-only to someone who may not edit it, without asking the node", async ({
  page,
  node,
}) => {
  // The node answers recipe.write with deny: the same outline, with nothing to change.
  await page.route("**/api/checks", async (route) => {
    const response = await route.fetch();
    const body = route.request().postDataJSON() as { checks: Array<{ action: string }> };
    const data = (await response.json()) as { decisions: Array<Record<string, unknown>> };
    body.checks.forEach((check, index) => {
      if (check.action === "recipe.write")
        data.decisions[index] = {
          status: "deny",
          reason: "Only node admins edit recipes.",
          missing: [],
          extendUrl: null,
        };
    });
    await route.fulfill({ response, json: data });
  });
  const asked: Array<string> = [];
  page.on("request", (request) => {
    if (request.url().includes("/api/recipe-checks")) asked.push(request.url());
  });
  await page.goto(`/node/recipes/${node.recipe}`);
  const main = page.getByRole("main");
  await expect(main.getByText("Read-only")).toBeVisible();
  await expect(main.getByRole("button", { name: /^Add/u })).toHaveCount(0);
  await expect(main.getByRole("button", { name: /^Review/u })).toHaveCount(0);
  await main.getByRole("button", { name: /^Container/u }).click();
  const sheet = page.getByRole("dialog", { name: "Container" });
  await expect(sheet.getByRole("textbox", { name: "Image" })).not.toBeEditable();
  await page.keyboard.press("Escape");
  await main.getByRole("button", { name: "YAML", exact: true }).click();
  await expect(main.getByRole("textbox", { name: /^YAML of / })).toHaveAttribute(
    "aria-readonly",
    "true",
  );
  expect(asked).toEqual([]);
});

test("keeps the draft and the sheet through the phone keyboard and a rotation @phone", async ({
  page,
}) => {
  await page.goto("/node/recipes/new");
  await page.getByRole("button", { name: /^Add a variable/u }).click();
  const sheet = page.getByRole("dialog", { name: "Variable NEW_VARIABLE" });
  const help = sheet.getByRole("textbox", { name: "Help" });
  await help.fill("Shown when someone makes a server.");
  await help.focus();
  await setSimulatedKeyboardHeight(page, 380);
  await checkTaskSurface(sheet);
  expect((await boxOf(sheet)).y + (await boxOf(sheet)).height).toBeLessThanOrEqual(381);
  await setSimulatedKeyboardHeight(page, null);
  const { width, height } = page.viewportSize() ?? { width: 390, height: 844 };
  await page.setViewportSize({ width: height, height: width });
  await expect(help).toHaveValue("Shown when someone makes a server.");
  await page.setViewportSize({ width, height });
  await expect(help).toHaveValue("Shown when someone makes a server.");
  const done = sheet.getByRole("button", { name: "Done" });
  expect((await boxOf(done)).height).toBeGreaterThanOrEqual(44);
  await done.click();
  const row = page.getByRole("button", { name: /^NEW_VARIABLE Shown when/u });
  await expect(row).toBeFocused();
  expect((await boxOf(row)).height).toBeGreaterThanOrEqual(44);
});

const RUN: Schemas["UnitRun"] = {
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
  await page.route(`**/api/units/${node.server}/runs*`, (route) =>
    route.fulfill({ json: { cursor: "1:1", runs: [RUN], nextBefore: null } }),
  );
  await page.route(`**/api/units/${node.server}/runs/${RUN.id}/logs*`, (route) =>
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
      } satisfies Schemas["RunLogs"],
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

test("restores the script box when a form edit is refused for size", async ({ page, node }) => {
  const base =
    'slug: refused-script-e2e\nname: Refused Script\nkind: app\nruntime: {image: "alpine:3", user: {uid: 1000, gid: 1000}}\nvolumes: [{name: data, target: /data}]\ninstall: [{name: One, shell: {script: echo1}}]\n';
  const made = await node.call<{ readonly id: string }>("POST", "/api/recipes", {
    slug: "refused-script-e2e",
    name: "Refused Script",
    yaml: base,
  });
  try {
    await page.goto(`/node/recipes/${made.id}`);
    const sheet = page.getByRole("dialog");
    await page.getByRole("button", { name: /^1\. One/u }).click();
    await sheet.locator(".cm-line", { hasText: "echo1" }).click();
    await page.keyboard.press("End");
    await page.keyboard.insertText("x".repeat(262_145));
    await expect(sheet.getByRole("alert")).toContainText("256 KiB");
    await expect(sheet.locator(".cm-content")).toHaveText("echo1");
    await sheet.getByRole("textbox", { name: "Name" }).fill("Renamed");
    await expect(sheet.getByRole("alert")).toHaveCount(0);
    await expect(sheet.locator(".cm-content")).toHaveText("echo1");
  } finally {
    await node.call("DELETE", `/api/recipes/${made.id}`);
  }
});

test("gives Escape to a tooltip over a revision before the revision @mobile @firefox", async ({
  page,
  node,
}) => {
  const { recipe } = await node.call<{
    recipe: { latestRevision: { id: string; number: number } };
  }>("GET", `/api/recipes/${node.recipe}`);
  const { id, number } = recipe.latestRevision;
  await page.goto(`/node/recipes/${node.recipe}?tab=revisions&revision=${id}`);
  const revision = page.getByRole("region", { name: new RegExp(`^Revision #${number}`, "u") });
  await expect(revision).toBeVisible();
  const opened = page.locator('[style*="--transform-origin"] > [data-open]');
  // A tooltip opens for keyboard focus.
  await page.keyboard.press("Shift");
  await revision.locator("[data-tooltip-trigger]").first().focus();
  await expect(opened).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(opened).toHaveCount(0);
  await expect(revision).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(revision).toBeHidden();
});
