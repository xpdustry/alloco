/**
 * The Files tab's layout and editor, at desktop, narrow desktop and phone widths. The phone project
 * also opens the desktop widths, as a laptop with a touchscreen would.
 */
import { expect, type Page } from "@playwright/test";

import { checkCompactControls } from "./compact.ts";
import {
  assertCleanLayout,
  boxOf,
  isCompactViewport,
  seededPlaces,
  setSimulatedKeyboardHeight,
  test,
  waitUntilSettled,
} from "./visualHelpers.ts";

const FOLDER = "/data/config/distributor";
const FILE = `${FOLDER}/config.yaml`;
const LONG = `# ${"a long comment ".repeat(20)}`;
const TEXT = `${LONG}\nserver-name: survival\nmax-players: 24\n`;

const DESKTOP = [
  { width: 1440, height: 900 },
  { width: 930, height: 840 },
];
const PHONE = [
  { width: 390, height: 844 },
  { width: 320, height: 640 },
];

/** A seeded server with a volume, holding a nested file with one long line. */
const openFiles = async (page: Page) => {
  const { orgPath, projectPath } = await seededPlaces(page);
  const unit = await page.evaluate(
    async ({ project, folder, file, text }) => {
      const answer = await fetch(`/v1/projects/${project}/units`);
      const {
        units,
      }: { units: ReadonlyArray<{ id: string; config: { mounts: Array<unknown> } }> } =
        await answer.json();
      const id = units.find((each) => each.config.mounts.length > 0)?.id;
      if (id === undefined) throw new Error("No seeded server with a volume");
      const files = `/v1/units/${id}/files`;
      const parent = folder.slice(0, folder.lastIndexOf("/"));
      for (const path of [parent, folder]) {
        const at = path.lastIndexOf("/");
        const listing = await fetch(`${files}?path=${encodeURIComponent(path.slice(0, at))}`);
        const { entries }: { entries: ReadonlyArray<{ name: string }> } = await listing.json();
        if (entries.some((entry) => entry.name === path.slice(at + 1))) continue;
        await fetch(`${files}/mkdir`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ path }),
        });
      }
      const write = await fetch(`${files}/content?path=${encodeURIComponent(file)}`, {
        method: "PUT",
        headers: { "content-type": "application/octet-stream", "if-match": "*" },
        body: text,
      });
      if (!write.ok) throw new Error(await write.text());
      return id;
    },
    { project: projectPath.split("/").at(-1) ?? "", folder: FOLDER, file: FILE, text: TEXT },
  );
  return `${orgPath}/servers/${unit}/files`;
};

const openFile = async (page: Page, files: string) => {
  await page.goto(`${files}?file=${encodeURIComponent(FILE)}`);
  await expect(page.getByRole("textbox", { name: `Contents of ${FILE}` })).toBeVisible();
  await waitUntilSettled(page);
};

const pick = async (page: Page, name: string) => {
  await page.getByRole("button", { name: "More file actions" }).click();
  await page.getByRole("menu").getByText(name, { exact: true }).click();
  await expect(page.getByRole("menu")).toHaveCount(0);
};

test("Files headers share one control height and their dividers meet @mobile", async ({ page }) => {
  const files = await openFiles(page);
  for (const size of DESKTOP) {
    await page.setViewportSize(size);
    await page.goto(`${files}?path=${encodeURIComponent(FOLDER)}`);
    await waitUntilSettled(page);
    const filter = page
      .getByRole("textbox", { name: "Find a file in open folders" })
      .locator("xpath=ancestor::*[@data-slot='input-group'][1]");
    const heights = {
      find: (await boxOf(filter)).height,
      new: (await boxOf(page.getByRole("button", { name: "New", exact: true }))).height,
      upload: (await boxOf(page.getByRole("button", { name: "Upload", exact: true }))).height,
    };
    expect(heights, `${size.width}`).toEqual({ find: 32, new: 32, upload: 32 });
    for (const bar of await page.locator('main [data-slot="header-bar"]:visible').all())
      expect((await boxOf(bar)).height, `${size.width}: header`).toBe(48);
    const explorer = await boxOf(page.getByText("Explorer", { exact: true }).locator(".."));
    const head = await boxOf(page.getByRole("table").locator("thead"));
    expect(explorer.y + explorer.height, `${size.width}: dividers`).toBe(head.y + head.height);
    await checkCompactControls(page);
  }
});

test("shortens a file's directory only when its header is full @mobile", async ({ page }) => {
  const files = await openFiles(page);
  const copy = page.getByRole("button", { name: "Copy file path" });
  const measure = () =>
    copy.evaluate((button) => {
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
  await page.setViewportSize({ width: 1440, height: 900 });
  await openFile(page, files);
  await expect.poll(measure).toEqual({ directory: false, name: false, stacked: false });
  await page.setViewportSize({ width: 930, height: 840 });
  await expect.poll(measure).toEqual({ directory: true, name: false, stacked: false });
  for (const size of PHONE) {
    await page.setViewportSize(size);
    await expect.poll(measure, { message: `${size.width}` }).toMatchObject({
      name: false,
      stacked: true,
    });
  }
});

test("scrolls long lines beneath opaque line numbers @mobile", async ({ page }) => {
  const files = await openFiles(page);
  for (const size of [...DESKTOP, ...PHONE]) {
    await page.setViewportSize(size);
    await openFile(page, files);
    await page.locator(".cm-scroller").evaluate((scroller) => scroller.scrollTo({ left: 300 }));
    for (const palette of ["bissap", "braise", "lagune", null]) {
      const gutter = await page.evaluate((imprime) => {
        if (imprime === null) document.documentElement.removeAttribute("data-imprime");
        else document.documentElement.setAttribute("data-imprime", imprime);
        const numbers = document.querySelector(".cm-gutters");
        const paper = numbers?.closest(".editor-paper");
        if (!numbers || !paper) throw new Error("Missing editor");
        const box = numbers.getBoundingClientRect();
        const line = document.querySelector(".cm-line")?.getBoundingClientRect();
        return {
          colors: [numbers, paper].map((each) => getComputedStyle(each).backgroundColor),
          covers: line !== undefined && line.left < box.left,
          onTop: numbers.contains(
            document.elementFromPoint(box.left + box.width / 2, box.top + 16),
          ),
        };
      }, palette);
      const label = `${size.width} ${palette}`;
      expect(gutter, label).toMatchObject({ covers: true, onTop: true });
      // An alpha below 1 is spelled rgba(…), color(… / a) or transparent.
      for (const color of gutter.colors) expect(color, label).not.toMatch(/rgba|\/|transparent/u);
    }
  }
});

test("finds, wraps and discards in an open file @mobile", async ({ page }) => {
  const files = await openFiles(page);
  const sizes = isCompactViewport(page) ? PHONE : DESKTOP;
  const editor = page.getByRole("textbox", { name: `Contents of ${FILE}` });
  const scroller = page.locator(".cm-scroller");
  const sideways = () => scroller.evaluate((node) => node.scrollWidth - node.clientWidth);
  for (const size of sizes) {
    await page.setViewportSize(size);
    await openFile(page, files);

    await pick(page, "Find in file");
    const bar = page.getByRole("search", { name: "Find in text" });
    const field = bar.getByRole("textbox", { name: "Find" });
    await expect(field).toBeFocused();
    await page.keyboard.insertText("server");
    await expect(bar).toContainText("1 / 1");
    await bar.getByRole("button", { name: "Show replace" }).click();
    await expect(bar.getByRole("textbox", { name: "Replace" })).toBeVisible();
    const box = await boxOf(bar);
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(size.width);
    expect(await bar.evaluate((node) => node.scrollWidth - node.clientWidth)).toBe(0);
    await checkCompactControls(page);
    // The bar always sits above the editor so it never obscures the first lines or selected matches.
    expect((await boxOf(scroller)).y).toBeGreaterThanOrEqual(box.y + box.height);
    if (size.width === 320) {
      await setSimulatedKeyboardHeight(page, 360);
      await waitUntilSettled(page);
      expect((await boxOf(scroller)).height).toBeGreaterThanOrEqual(80);
      await setSimulatedKeyboardHeight(page, null);
    }
    await bar.getByRole("button", { name: "Close", exact: true }).click();
    await expect(bar).toHaveCount(0);

    expect(await sideways()).toBeGreaterThan(0);
    await pick(page, "Wrap long lines");
    await expect.poll(sideways).toBe(0);
    await page.reload();
    await expect(editor).toBeVisible();
    await expect.poll(sideways).toBe(0);
    await page.getByRole("button", { name: "More file actions" }).click();
    const wrap = page.getByRole("menuitemcheckbox", { name: "Wrap long lines" });
    await expect(wrap).toHaveAttribute("aria-checked", "true");
    await wrap.click();
    await expect.poll(sideways).toBeGreaterThan(0);

    await editor.focus();
    await page.keyboard.press("ControlOrMeta+End");
    await page.keyboard.insertText("unwanted: yes");
    const discard = page.getByRole("button", { name: "Discard", exact: true });
    await expect(discard).toBeVisible();
    for (const name of ["Discard", "Save and restart", "Save"]) {
      const action = await boxOf(page.getByRole("button", { name, exact: true }));
      expect(action.x, name).toBeGreaterThanOrEqual(0);
      expect(action.x + action.width, name).toBeLessThanOrEqual(size.width);
    }
    await assertCleanLayout(page, `dirty file at ${size.width}`);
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
  }
});
