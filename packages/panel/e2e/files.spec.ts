/**
 * The Files tab's layout and editor on tight desktop and portrait phone widths.
 */
import { expect, type Page } from "@playwright/test";

import { checkCompactControls } from "./compact.ts";
import { boxOf, setSimulatedKeyboardHeight } from "./harness.ts";
import { assertCleanLayout, test, waitUntilSettled } from "./visualHelpers.ts";

const FOLDER = "/data/config/distributor";
const FILE = `${FOLDER}/config.yaml`;
const LONG = `# ${"a long comment ".repeat(20)}`;
const TEXT = `${LONG}\nserver-name: survival\nmax-players: 24\n`;

test.beforeAll(async ({ node }) => {
  await node.call("POST", `/v1/units/${node.paper}/files/mkdir`, { path: FOLDER });
  await node.write(FILE, TEXT);
});

const measurePath = (page: Page) =>
  page.getByRole("button", { name: "Copy file path" }).evaluate((button) => {
    const cut = (element: Element | null | undefined) =>
      element === null || element === undefined || element.scrollWidth > element.clientWidth;
    const name = button.querySelector('[data-slot="file-name"]');
    const directory = name?.previousElementSibling;
    return {
      directory: cut(directory),
      name: [...(name?.querySelectorAll(".truncate") ?? [])].some(cut),
      stacked:
        (name?.getBoundingClientRect().top ?? 0) >=
        (directory?.getBoundingClientRect().bottom ?? Number.POSITIVE_INFINITY),
    };
  });

const pick = async (page: Page, name: string) => {
  await page.getByRole("button", { name: "More file actions" }).click();
  await page.getByRole("menu").getByText(name, { exact: true }).click();
  await expect(page.getByRole("menu")).toHaveCount(0);
};

const exerciseEditor = async (
  page: Page,
  width: number,
  options: { readonly checkReload: boolean; readonly checkKeyboard: boolean },
) => {
  const editor = page.getByRole("textbox", { name: `Contents of ${FILE}` });
  const scroller = page.locator(".cm-scroller");
  const sideways = () => scroller.evaluate((el) => el.scrollWidth - el.clientWidth);
  const phone = width < 768;

  await pick(page, "Find in file");
  const bar = page.getByRole("search", { name: "Find in text" });
  await expect(bar.getByRole("textbox", { name: "Find" })).toBeFocused();
  await page.keyboard.insertText("server");
  await expect(bar).toContainText("1 / 1");
  await bar.getByRole("button", { name: "Show replace" }).click();
  await expect(bar.getByRole("textbox", { name: "Replace" })).toBeVisible();
  const box = await boxOf(bar);
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(width);
  expect(await bar.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
  await checkCompactControls(page);
  // The bar sits above the editor's first lines, or sticks above the text where the page scrolls
  // it, and never covers the selected match.
  const above = await boxOf(bar);
  expect(above.y).toBeGreaterThanOrEqual(0);
  if (!phone) expect((await boxOf(scroller)).y).toBeGreaterThanOrEqual(above.y + above.height);
  expect((await boxOf(page.locator(".cm-searchMatch-selected"))).y).toBeGreaterThanOrEqual(
    above.y + above.height,
  );
  if (options.checkKeyboard) {
    await setSimulatedKeyboardHeight(page, 360);
    await waitUntilSettled(page);
    expect((await boxOf(scroller)).height).toBeGreaterThanOrEqual(80);
    const sticky = await boxOf(bar);
    const match = await boxOf(page.locator(".cm-searchMatch-selected"));
    expect(match.y).toBeGreaterThanOrEqual(sticky.y + sticky.height);
    expect(match.y + match.height).toBeLessThanOrEqual(360);
    await setSimulatedKeyboardHeight(page, null);
  }
  await bar.getByRole("button", { name: "Close", exact: true }).click();
  await expect(bar).toHaveCount(0);

  // Long lines stay unwrapped until this browser turns wrapping on, from beside the file's menu
  // even on a phone, where Pin moves into the menu to leave the name its room.
  const wrap = page.getByRole("button", { name: "Wrap long lines" });
  const wrapped = (on: boolean) => expect(wrap).toHaveAttribute("aria-pressed", String(on));
  await wrapped(false);
  await expect.poll(sideways).toBeGreaterThan(0);
  await wrap.click();
  await wrapped(true);
  await expect.poll(sideways).toBe(0);
  if (options.checkReload) {
    await page.reload();
    await expect(editor).toBeVisible();
    await wrapped(true);
    await expect.poll(sideways).toBe(0);
  }

  await editor.focus();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.insertText("unwanted: yes");
  const discard = page.getByRole("button", { name: "Discard", exact: true });
  await expect(discard).toBeVisible();
  for (const name of ["Discard", "Save and restart", "Save"]) {
    const action = await boxOf(page.getByRole("button", { name, exact: true }));
    expect(action.x, name).toBeGreaterThanOrEqual(0);
    expect(action.x + action.width, name).toBeLessThanOrEqual(width);
  }
  await assertCleanLayout(page, `dirty file at ${width}`);
  await checkCompactControls(page);
  await discard.click();
  const dialog = page.getByRole("alertdialog", { name: "Discard unsaved changes?" });
  await dialog.getByRole("button", { name: "Keep editing" }).click();
  await expect(editor).toContainText("unwanted: yes");
  await discard.click();
  await dialog.getByRole("button", { name: "Discard changes" }).click();
  await expect(editor).not.toContainText("unwanted: yes");
  await expect(discard).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
};

test("aligns Files headers, shortens paths over opaque gutters, and finds, wraps and discards", async ({
  page,
  node,
}) => {
  await page.setViewportSize({ width: 930, height: 840 });
  await page.goto(`${node.paperPath}/files?path=${encodeURIComponent(FOLDER)}`);
  await waitUntilSettled(page);

  const filter = page
    .getByRole("textbox", { name: "Find a file in open folders" })
    .locator("xpath=ancestor::*[@data-slot='input-group'][1]");
  expect({
    find: (await boxOf(filter)).height,
    new: (await boxOf(page.getByRole("button", { name: "New", exact: true }))).height,
    upload: (await boxOf(page.getByRole("button", { name: "Upload", exact: true }))).height,
  }).toEqual({ find: 32, new: 32, upload: 32 });
  for (const bar of await page.locator('main [data-slot="header-bar"]:visible').all()) {
    expect((await boxOf(bar)).height, "930: header").toBe(48);
  }
  const explorer = await boxOf(page.getByText("Explorer", { exact: true }).locator(".."));
  const head = await boxOf(page.getByRole("table").locator("thead"));
  expect(explorer.y + explorer.height, "930: dividers").toBe(head.y + head.height);
  await checkCompactControls(page);

  await page.getByRole("table").getByRole("button", { name: "config.yaml", exact: true }).click();
  await expect(page.getByRole("textbox", { name: `Contents of ${FILE}` })).toBeVisible();
  await waitUntilSettled(page);

  // The explorer hides from its own header, and the file's header brings it back.
  const finder = page.getByRole("textbox", { name: "Find a file in open folders" });
  const hide = page.getByRole("button", { name: "Hide explorer" });
  const reopen = page.getByRole("button", { name: "Show explorer" });
  await expect(reopen).toHaveCount(0);
  await hide.click();
  await expect(finder).toBeHidden();
  await expect(reopen).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(finder).toBeVisible();
  await expect(hide).toBeFocused();
  await expect(reopen).toHaveCount(0);

  await expect
    .poll(() => measurePath(page), { message: "930" })
    .toMatchObject({ directory: true, name: false, stacked: false });
  // Unwrapped, the gutter must cover text scrolled underneath it.
  await expect(page.getByRole("button", { name: "Wrap long lines" })).toHaveAttribute(
    "aria-pressed",
    "false",
  );
  await page.locator(".cm-scroller").evaluate((scroller) => scroller.scrollTo({ left: 300 }));
  const html = page.locator("html");
  await expect(html).not.toHaveAttribute("data-imprime");
  for (const palette of ["Bissap", "Braise", "Deep Obsidian", "Lagune"]) {
    await page.getByRole("button", { name: "Theme", exact: true }).click();
    await page.getByRole("menuitemradio", { name: palette }).click();
    if (palette === "Deep Obsidian") await expect(html).not.toHaveAttribute("data-imprime");
    else await expect(html).toHaveAttribute("data-imprime", palette.toLowerCase());
    const gutter = await page.evaluate(() => {
      const numbers = document.querySelector(".cm-gutters");
      const paper = numbers?.closest(".editor-paper");
      if (!numbers || !paper) throw new Error("Missing editor");
      const box = numbers.getBoundingClientRect();
      const line = document.querySelector(".cm-line")?.getBoundingClientRect();
      return {
        colors: [numbers, paper].map((each) => getComputedStyle(each).backgroundColor),
        covers: line !== undefined && line.left < box.left,
        onTop: numbers.contains(document.elementFromPoint(box.left + box.width / 2, box.top + 16)),
      };
    });
    const label = `930 ${palette}`;
    expect(gutter, label).toMatchObject({ covers: true, onTop: true });
    for (const color of gutter.colors) expect(color, label).not.toMatch(/rgba|\/|transparent/u);
  }
  await page.locator(".cm-scroller").evaluate((scroller) => scroller.scrollTo({ left: 0 }));

  await page.setViewportSize({ width: 1440, height: 900 });
  await expect
    .poll(() => measurePath(page), { message: "1440" })
    .toMatchObject({ directory: false, name: false, stacked: false });
  await page.setViewportSize({ width: 930, height: 840 });
  await waitUntilSettled(page);

  await exerciseEditor(page, 930, { checkReload: true, checkKeyboard: false });
  await expect(html).toHaveAttribute("data-imprime", "lagune");
});

test("opens replace with Ctrl+R instead of reloading the page", async ({ page, node }) => {
  await page.goto(`${node.paperPath}/files?file=${encodeURIComponent(FILE)}`);
  const editor = page.getByRole("textbox", { name: `Contents of ${FILE}` });
  await editor.click();
  await page.evaluate(() => document.documentElement.setAttribute("data-same-page", ""));
  await page.keyboard.press("Control+r");
  const bar = page.getByRole("search", { name: "Find in text" });
  const replace = bar.getByRole("textbox", { name: "Replace" });
  await expect(replace).toBeVisible();
  await bar.getByRole("textbox", { name: "Find" }).fill("survival");
  await replace.fill("creative");
  await bar.getByRole("button", { name: "All", exact: true }).click();
  await expect(editor).toContainText("server-name: creative");
  await page.keyboard.press("Control+r");
  await expect(replace).toBeHidden();
  await expect(page.locator("html")).toHaveAttribute("data-same-page", "");
});

test("stacks the file path, clears the keyboard for Find, wraps, and discards @phone", async ({
  page,
  node,
}) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto(`${node.paperPath}/files?file=${encodeURIComponent(FILE)}`);
  await expect(page.getByRole("textbox", { name: `Contents of ${FILE}` })).toBeVisible();
  await waitUntilSettled(page);
  await expect
    .poll(() => measurePath(page), { message: "320" })
    .toMatchObject({ name: false, stacked: true });
  // One pane at a time: the file's header leads back to the tree, which has nothing to hide.
  await expect(page.getByRole("button", { name: "Hide explorer" })).toBeHidden();
  await expect(page.getByRole("button", { name: "Show file tree" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Pin file" })).toHaveCount(0);
  await page.getByRole("button", { name: "More file actions" }).click();
  await expect(page.getByRole("menuitem", { name: "Pin file" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await exerciseEditor(page, 320, { checkReload: false, checkKeyboard: true });
});

test("keeps Hide explorer reachable with all three filters in a narrow split view", async ({
  page,
  node,
}) => {
  await page.setViewportSize({ width: 680, height: 840 });
  await page.route("**/managed-files", (route) =>
    route.fulfill({ json: { files: [{ target: "/data/managed.yaml" }] } }),
  );
  await page.route("**/key-patches", (route) =>
    route.fulfill({
      json: {
        patches: [{ target: "/data/patched.yaml", entries: [{ key: "port", value: "80" }] }],
      },
    }),
  );
  await page.goto(`${node.paperPath}/files?file=${encodeURIComponent(FILE)}`);
  // Below 768 px the file's header leaves Pin in its menu.
  await pick(page, "Pin file");
  await expect(page.getByRole("button", { name: /^Show only /u })).toHaveCount(3);
  await waitUntilSettled(page);
  await page.getByRole("button", { name: "Hide explorer" }).click();
  await expect(page.getByRole("button", { name: "Show explorer" })).toBeVisible();
  // The node outlives the test.
  await node.call("PUT", "/v1/me/pins", { pin: { unitId: node.paper, path: FILE }, pinned: false });
});
