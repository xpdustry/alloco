import { expect, type Page } from "@playwright/test";

import { checkCompactControls } from "./compact.ts";
import { boxOf, setSimulatedKeyboardHeight, type WorkerNode } from "./harness.ts";
import { assertCleanLayout, test, waitUntilSettled } from "./visualHelpers.ts";

const FOLDER = "/data/config/distributor";
const FILE = `${FOLDER}/config.yaml`;
const LONG = `# ${"a long comment ".repeat(20)}`;
const TEXT = `${LONG}\nserver-name: survival\nmax-players: 24\n`;

test.beforeAll(async ({ node }) => {
  await node.call("POST", `/v1/units/${node.paper}/files/mkdir`, { path: FOLDER });
  await node.write(FILE, TEXT);
});

/** How the file's name and folder fit the pane's header, whole or cut. */
const measurePath = (page: Page) =>
  page.getByRole("button", { name: "Copy file path" }).evaluate((button) => {
    const cut = (element: Element | null | undefined) =>
      element === null || element === undefined || element.scrollWidth > element.clientWidth;
    const name = button.querySelector('[data-slot="file-name"]');
    return {
      directory: cut(name?.previousElementSibling),
      name: [...(name?.querySelectorAll(".truncate") ?? [])].some(cut),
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

  // A phone has Find beside its menu, and the wrap toggle in it.
  if (phone) await page.getByRole("button", { name: "Find in file" }).click();
  else await pick(page, "Find in file");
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

  // Lines wrap on a phone and not on the desktop, until this browser chooses.
  const wrap = page.getByRole("button", { name: "Wrap long lines" });
  const wrapped = (on: boolean) =>
    phone
      ? expect.poll(sideways)[on ? "toBe" : "toBeGreaterThan"](0)
      : expect(wrap).toHaveAttribute("aria-pressed", String(on));
  await wrapped(phone);
  if (phone) await pick(page, "Wrap long lines");
  else await wrap.click();
  await wrapped(!phone);
  if (phone) await pick(page, "Wrap long lines");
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
  const offered = page.getByRole("button", { name: "Discard", exact: true });
  const discard = () => (phone ? pick(page, "Discard changes…") : offered.click());
  await expect(page.getByRole("button", { name: "Save", exact: true })).toBeEnabled();
  for (const name of [...(phone ? [] : ["Discard"]), "Save and restart", "Save"]) {
    const action = await boxOf(page.getByRole("button", { name, exact: true }));
    expect(action.x, name).toBeGreaterThanOrEqual(0);
    expect(action.x + action.width, name).toBeLessThanOrEqual(width);
  }
  await assertCleanLayout(page, `dirty file at ${width}`);
  await checkCompactControls(page);
  await discard();
  const dialog = page.getByRole("alertdialog", { name: "Discard unsaved changes?" });
  await dialog.getByRole("button", { name: "Keep editing" }).click();
  await expect(editor).toContainText("unwanted: yes");
  await discard();
  await dialog.getByRole("button", { name: "Discard changes" }).click();
  await expect(editor).not.toContainText("unwanted: yes");
  await expect(offered).toHaveCount(0);
  // A phone's foot goes with the changes; the desktop's bar stays.
  const save = page.getByRole("button", { name: "Save", exact: true });
  if (phone) await expect(save).toHaveCount(0);
  else await expect(save).toBeDisabled();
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
  for (const bar of await page.locator('main [data-slot="pane-bar"]:visible').all()) {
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
    .toMatchObject({ directory: true, name: false });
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
    .toMatchObject({ directory: false, name: false });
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

test("gives an open file the screen, clears the keyboard for Find, wraps, and discards @phone", async ({
  page,
  node,
}) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto(`${node.paperPath}/files?file=${encodeURIComponent(FILE)}`);
  await expect(page.getByRole("textbox", { name: `Contents of ${FILE}` })).toBeVisible();
  await waitUntilSettled(page);
  // The header is the file's: its name, its folder and the way back. The server's sections wait there.
  await expect(page.getByRole("heading", { name: "config.yaml", level: 1 })).toBeVisible();
  await expect(page.getByRole("link", { name: `Back to ${FOLDER}` })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Server sections" })).toBeHidden();
  await expect(page.getByRole("button", { name: "Hide explorer" })).toBeHidden();
  await exerciseEditor(page, 320, { checkReload: false, checkKeyboard: true });

  await pick(page, "Show file tree");
  await expect(page.getByRole("tree")).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Server sections" })).toBeVisible();
  await page.getByRole("treeitem", { name: "config.yaml" }).click();
  await expect(page.getByRole("heading", { name: "config.yaml", level: 1 })).toBeVisible();
});

/** A phone's keyboard, open over the lower half. */
const KEYBOARD_LEAVES = 400;

const TALL = `${FOLDER}/tall.yaml`;
const tallText = Array.from({ length: 5000 }, (_, at) => `key-${at}: ${at}`).join("\n");

const openTall = async (page: Page, node: WorkerNode) => {
  await node.write(TALL, tallText);
  // Folder by folder, as a person gets there, for Back to have somewhere to go.
  await page.goto(`${node.paperPath}/files`);
  for (const name of ["config", "distributor", "tall.yaml"])
    await page.getByRole("button", { name, exact: true }).click();
  const editor = page.getByRole("textbox", { name: `Contents of ${TALL}` });
  await expect(editor).toBeVisible();
  await expect(editor).not.toHaveAttribute("aria-readonly", "true");
  await waitUntilSettled(page);
  return editor;
};

test("types above a phone's keyboard with nothing moving, and saves from there @touch", async ({
  page,
  node,
}) => {
  const editor = await openTall(page, node);
  const line = page.locator(".cm-line").filter({ hasText: /^\s*key-6: 6/u });
  await line.click();
  await expect(page.getByRole("toolbar", { name: "Typing keys" })).toHaveCount(0);
  await setSimulatedKeyboardHeight(page, KEYBOARD_LEAVES);
  const keys = page.getByRole("toolbar", { name: "Typing keys" });
  await expect(keys).toBeVisible();
  const bar = await boxOf(keys);
  expect(Math.round(bar.y + bar.height), "on the keyboard").toBe(KEYBOARD_LEAVES);
  await expect(keys.getByRole("button", { name: "Undo" })).toBeDisabled();
  await expect(keys.getByRole("button", { name: "Save" })).toHaveCount(0);

  await page.keyboard.press("End");
  const [before, height] = [(await boxOf(line)).y, (await boxOf(keys)).height];
  await keys.getByRole("button", { name: "Insert #" }).click();
  await expect(line).toHaveText("key-6: 6#");
  await expect(editor).toBeFocused();
  const save = keys.getByRole("button", { name: "Save", exact: true });
  await expect(save).toBeVisible();
  expect((await boxOf(line)).y, "the line typed in").toBe(before);
  expect((await boxOf(keys)).height, "the keys").toBe(height);

  await keys.getByRole("button", { name: "Undo" }).click();
  await expect(line).toHaveText("key-6: 6");
  await expect(save).toHaveCount(0);
  // Nothing left to take back: a press on it must not shut the keyboard either.
  const undo = await boxOf(keys.getByRole("button", { name: "Undo" }));
  await page.touchscreen.tap(undo.x + undo.width / 2, undo.y + undo.height / 2);
  await expect(editor).toBeFocused();
  await keys.getByRole("button", { name: "Redo" }).click();
  await keys.getByRole("button", { name: "Indent", exact: true }).click();
  await expect(line).toHaveText("  key-6: 6#");
  await save.click();
  await expect(save).toHaveCount(0);
  await expect(editor).toBeFocused();
  expect((await node.read(TALL)).split("\n")[6]).toBe("  key-6: 6#");
});

test("keeps an undo made while a slow save is on its way @phone", async ({ page, node }) => {
  await node.write(FILE, TEXT);
  await page.goto(`${node.paperPath}/files?file=${encodeURIComponent(FILE)}`);
  const editor = page.getByRole("textbox", { name: `Contents of ${FILE}` });
  await expect(editor).toBeVisible();
  const answered = Promise.withResolvers<void>();
  await page.route(/\/files\/content\?/u, async (route) => {
    if (route.request().method() === "PUT") await answered.promise;
    await route.continue();
  });
  await editor.focus();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.insertText("unwanted: yes");
  const saved = page.waitForResponse((response) => response.request().method() === "PUT");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await editor.focus();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(editor).not.toContainText("unwanted: yes");
  answered.resolve();
  await saved;
  // What was saved has the line, so its undoing is a change left to save.
  const save = page.getByRole("button", { name: "Save", exact: true });
  await expect(save).toBeEnabled();
  await expect(editor).not.toContainText("unwanted: yes");
  await save.click();
  await expect.poll(() => node.read(FILE)).toBe(TEXT);
});

test("opens unsaved text again after its file was deleted and the page reloaded @phone", async ({
  page,
  node,
  refusals,
}) => {
  const doomed = `${FOLDER}/doomed.yaml`;
  await node.write(doomed, TEXT);
  await page.goto(`${node.paperPath}/files?file=${encodeURIComponent(doomed)}`);
  const editor = page.getByRole("textbox", { name: `Contents of ${doomed}` });
  await expect(editor).toBeVisible();
  await editor.focus();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.insertText("rescued: yes");
  await expect(page.getByRole("button", { name: "Save", exact: true })).toBeEnabled();
  refusals.push({
    method: "GET",
    path: `/v1/units/${node.paper}/files/content`,
    status: 404,
  });
  await node.call("POST", `/v1/units/${node.paper}/files/delete`, { path: doomed });
  await page.reload();
  await expect(editor).toContainText("rescued: yes");
  await page.getByRole("button", { name: "Save as new file" }).click();
  await expect(async () => {
    expect(await node.read(doomed)).toContain("rescued: yes");
  }).toPass();
  await expect(editor).toContainText("rescued: yes");
});

test("keeps Save in reach in a long file, and the last line clear of it @phone", async ({
  page,
  node,
}) => {
  const editor = await openTall(page, node);
  await editor.focus();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type("#");
  const save = page.getByRole("button", { name: "Save", exact: true });
  await expect(save).toBeInViewport({ ratio: 1 });
  const foot = await boxOf(page.getByRole("group", { name: "Unsaved changes" }));
  const last = page.locator(".cm-line").filter({ hasText: "key-4999: 4999#" });
  await expect
    .poll(async () => {
      const box = await boxOf(last);
      return box.y + box.height <= foot.y;
    })
    .toBe(true);
  await save.click();
  await expect(save).toHaveCount(0);
  expect(await node.read(TALL)).toBe(`${tallText}#`);
});

test("asks before a phone leaves a changed file, by Back twice or its button, and keeps it through a turn @phone", async ({
  page,
  node,
}) => {
  const editor = await openTall(page, node);
  await editor.focus();
  const kept = page.getByText("#key-0: 0");
  const discard = page.getByRole("alertdialog", { name: "Discard unsaved changes?" });
  const keep = discard.getByRole("button", { name: "Keep editing" });
  // Back on the very key, twice: neither may slip out before the change is guarded.
  await page.evaluate(() =>
    addEventListener(
      "beforeinput",
      () => {
        history.back();
        history.back();
      },
      { once: true, capture: true },
    ),
  );
  // One key: more would land on the question.
  await page.keyboard.type("#");
  await keep.click();
  await expect(discard).toBeHidden();
  await editor.focus();
  await expect(kept).toBeVisible();
  await expect(page).toHaveURL(/[?&]file=/u);

  await page.getByRole("link", { name: `Back to ${FOLDER}` }).click();
  await keep.click();
  await expect(kept).toBeVisible();

  const upright = page.viewportSize() ?? { width: 412, height: 839 };
  await page.setViewportSize({ width: upright.height, height: upright.width });
  await expect(kept).toBeVisible();
  await expect(page.getByRole("tree")).toBeHidden();
  await expect(page.getByRole("button", { name: "Save", exact: true })).toBeInViewport();
  await page.setViewportSize(upright);
  await expect(kept).toBeVisible();

  await page.getByRole("link", { name: `Back to ${FOLDER}` }).click();
  await discard.getByRole("button", { name: "Discard changes" }).click();
  await expect(page.getByRole("button", { name: "tall.yaml", exact: true })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Server sections" })).toBeVisible();
});

test("shows permissions without moving anything else @mobile", async ({ page, node }) => {
  await node.write(`${FOLDER}/a-name-long-enough-to-be-cut-on-a-phone.properties`, TEXT);
  await page.goto(`${node.paperPath}/files?path=${encodeURIComponent(FOLDER)}`);
  const toggle = page.getByRole("button", { name: "Show permissions" });
  const { width = 0, height = 0 } = page.viewportSize() ?? {};
  // Rows, sizes, dates and menus, wherever they show both times.
  const places = () =>
    page.locator("tbody tr").evaluateAll((rows) =>
      rows.map((row) => {
        const cells = [...row.children].filter(
          (cell) => cell.querySelector('[aria-label^="Permissions for"]') === null,
        );
        const at = (element: Element) => {
          const { x, y, width: wide, height: tall } = element.getBoundingClientRect();
          return [x, y, wide, tall].map(Math.round);
        };
        const [pick, , size, date, menu] = cells;
        return { row: at(row), pick: at(pick!), size: at(size!), date: at(date!), menu: at(menu!) };
      }),
    );
  for (const each of width < 768 ? [width, 360, 320] : [1440, 1024, 800]) {
    await page.setViewportSize({ width: each, height });
    await expect(toggle).toHaveAttribute("aria-pressed", "false");
    await waitUntilSettled(page);
    const before = await places();
    expect(before.length).toBeGreaterThan(1);
    await toggle.click();
    await expect(
      page.getByRole("button", { name: /^Permissions for config\.yaml/u }),
    ).toBeVisible();
    await waitUntilSettled(page);
    // On a phone the date makes room.
    const after = (await places()).map((row, index) =>
      row.date[2] === 0 ? { ...row, date: before[index]!.date } : row,
    );
    expect.soft(after, `at ${each}px`).toEqual(before);
    await toggle.click();
  }
});

test("keeps Hide explorer reachable with all three filters in a narrow split view", async ({
  page,
  node,
}) => {
  await page.setViewportSize({ width: 680, height: 840 });
  await page.route("**/managed-files", (route) =>
    route.fulfill({
      json: {
        cursor: "boot:1",
        files: [
          {
            id: "mfl_222222",
            unitId: node.paper,
            target: "/data/managed.yaml",
            executable: false,
            content: "port: 80",
            bytes: 8,
            large: false,
            revision: 1,
            createdAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      },
    }),
  );
  await page.route("**/key-patches", (route) =>
    route.fulfill({
      json: {
        cursor: "boot:1",
        patches: [
          {
            unitId: node.paper,
            target: "/data/patched.yaml",
            format: "yaml",
            entries: [{ key: "port", value: "80" }],
            revision: 1,
            createdAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      },
    }),
  );
  await page.goto(`${node.paperPath}/files?file=${encodeURIComponent(FILE)}`);
  // Below 768 px the file has the screen, with Pin in its menu. Its folder shares it with the tree.
  await pick(page, "Pin file");
  await page.getByRole("link", { name: `Back to ${FOLDER}` }).click();
  await expect(page.getByRole("button", { name: /^Show only /u })).toHaveCount(3);
  await waitUntilSettled(page);
  await page.getByRole("button", { name: "Hide explorer" }).click();
  await expect(page.getByRole("button", { name: "Show explorer" })).toBeVisible();
  // The node outlives the test.
  await node.call("PUT", "/v1/me/pins", { pin: { unitId: node.paper, path: FILE }, pinned: false });
});

test("resizes the explorer by pointer and by key, remembers it, and leaves the file its room", async ({
  page,
  node,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${node.paperPath}/files?path=${encodeURIComponent(FOLDER)}`);
  await waitUntilSettled(page);
  const edge = page.getByRole("separator", { name: "Resize explorer" });
  const explorer = page.locator('[data-slot="explorer-inner"]');
  const width = async () => (await boxOf(explorer)).width;
  const initial = await width();
  const { x, y, width: across, height } = await boxOf(edge);
  const [grabX, grabY] = [x + across / 2, y + height * 0.8];
  await page.mouse.move(grabX, grabY);
  await page.mouse.down();
  await page.mouse.move(grabX + 60, grabY);
  await page.mouse.move(grabX + 120, grabY);
  // At once: a transition would still be on its way.
  expect(await width()).toBe(initial + 120);
  await page.mouse.up();
  await page.keyboard.press("ArrowLeft");
  await expect(edge).toHaveAttribute("aria-valuenow", String(initial + 104));

  await page.keyboard.press("End");
  const widest = await width();
  await page.reload();
  await waitUntilSettled(page);
  expect(await width()).toBe(widest);
  await page.setViewportSize({ width: 1000, height: 900 });
  await expect.poll(width).toBeLessThan(widest);
  expect((await boxOf(page.getByRole("table"))).width).toBeGreaterThanOrEqual(350);
  await expect(edge).toHaveAttribute("aria-valuenow", String(await width()));
  // One above the other, there is no edge between them.
  await page.setViewportSize({ width: 800, height: 900 });
  await expect(edge).toBeHidden();

  await page.setViewportSize({ width: 1440, height: 900 });
  await edge.dblclick();
  await expect.poll(width).toBe(initial);
});
