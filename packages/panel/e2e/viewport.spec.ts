/**
 * The phone's frame against a soft keyboard, which shrinks and pans only the visual viewport, or which
 * Chromium lays over the page without panning it: the header stays on top, the composer and the
 * unsaved pill sit on the keyboard, and nothing hides under it.
 */
import { expect, type Locator, type Page } from "@playwright/test";

import { boxOf, followsKeyboard, setSimulatedKeyboard, test } from "./harness.ts";

const KEYBOARD = { height: 420, top: 90 };

const settlesAt = (locator: Locator, edge: "top" | "bottom", at: number) =>
  expect
    .poll(async () => {
      const box = await boxOf(locator);
      return Math.round(edge === "top" ? box.y : box.y + box.height);
    })
    .toBe(at);

const frame = (page: Page) => page.locator('[data-slot="sidebar-wrapper"]');

/** Where what shows of the page starts: a keyboard laid over the page never pans it. */
const topOf = async (page: Page, visible: { readonly top: number }) =>
  (await followsKeyboard(page)) ? 0 : visible.top;

test("keeps the console's header and composer in view with the keyboard open @touch", async ({
  page,
  node,
}) => {
  await page.goto(`${node.paperPath}/console`);
  const command = page.getByRole("textbox", { name: "Command" });
  await expect(command).toBeEnabled();
  await command.focus();
  await setSimulatedKeyboard(page, KEYBOARD);
  // The desktop's bar sits above the scroller, the phone's header sticks to the top of it.
  const header = page.locator("[data-chrome-bar], main header.sticky").first();
  const top = await topOf(page, KEYBOARD);
  await settlesAt(frame(page), "top", top);
  await settlesAt(frame(page), "bottom", KEYBOARD.top + KEYBOARD.height);
  expect((await boxOf(header)).y).toBeGreaterThanOrEqual(top);
  const field = await boxOf(command);
  expect(field.y + field.height).toBeLessThanOrEqual(KEYBOARD.top + KEYBOARD.height);
  expect(field.y + field.height).toBeGreaterThan(KEYBOARD.top + KEYBOARD.height - 64);

  await setSimulatedKeyboard(page, null);
  await settlesAt(frame(page), "top", 0);
  await settlesAt(frame(page), "bottom", page.viewportSize()?.height ?? 0);
});

test("makes room for the keyboard as soon as a field is tapped, and gives it back if none comes @phone", async ({
  page,
  node,
}) => {
  await page.goto(`${node.paperPath}/console`);
  test.skip(!(await followsKeyboard(page)), "only Chromium says how tall its keyboard is");
  const command = page.getByRole("textbox", { name: "Command" });
  await expect(command).toBeEnabled();
  const full = await page.evaluate(() => document.documentElement.clientHeight);
  await page.evaluate(() => localStorage.setItem("alloco_keyboard_tall", "300"));
  await command.tap();
  // Before Android says anything, the composer already stands where the last keyboard left it.
  await settlesAt(frame(page), "bottom", full - 300);
  const field = await boxOf(command);
  expect(field.y + field.height).toBeLessThanOrEqual(full - 300);
  // A hardware keyboard never sends one.
  await settlesAt(frame(page), "bottom", full);
});

test("lifts the unsaved pill and the edited field above the keyboard @touch", async ({
  page,
  node,
}) => {
  await page.goto(`${node.orgPath}/settings`);
  const name = page.getByRole("textbox", { name: "Name", exact: true });
  // Until the node says whether they may rename it, the field takes neither focus nor keys.
  await expect(name).toBeEnabled();
  await name.focus();
  await setSimulatedKeyboard(page, KEYBOARD);
  await name.pressSequentially("!");
  const pill = page.getByRole("region", { name: "Unsaved changes" });
  await expect(pill).toBeVisible();
  const top = await topOf(page, KEYBOARD);
  const bottom = KEYBOARD.top + KEYBOARD.height;
  await expect
    .poll(async () => {
      const box = await boxOf(pill);
      return box.y + box.height;
    })
    .toBeLessThanOrEqual(bottom);
  // The pill arrives with the first keystroke, so the field moves clear of it then.
  await expect
    .poll(async () => {
      const field = await boxOf(name);
      return field.y >= top && field.y + field.height <= (await boxOf(pill)).y;
    })
    .toBe(true);
  await pill.getByRole("button", { name: "Discard" }).click();
});

test("leaves a phone on its side the field being typed in, whole @touch", async ({
  page,
  node,
}) => {
  test.skip((page.viewportSize()?.width ?? 0) >= 768, "a phone on its side");
  await page.setViewportSize({ width: 844, height: 304 });
  // What Gboard leaves of a phone on its side.
  const tight = { top: 24, height: 67 };
  const inside = async (locator: Locator) => {
    const box = await boxOf(locator);
    const top = await topOf(page, tight);
    return box.y >= top && box.y + box.height <= tight.top + tight.height;
  };
  await page.goto(`${node.paperPath}/console`);
  const command = page.getByRole("textbox", { name: "Command" });
  await expect(command).toBeEnabled();
  await command.focus();
  // A dropped connection has a strip of its own to say so, and waits with it for the keyboard to go.
  await page.context().setOffline(true);
  await expect(page.getByRole("status").filter({ hasText: "Offline" })).toBeVisible();
  await setSimulatedKeyboard(page, tight);
  await expect.poll(() => inside(command)).toBe(true);
  await page.context().setOffline(false);
  await setSimulatedKeyboard(page, null);

  await page.getByRole("button", { name: /^Switch server/u }).click();
  const sheet = page.getByRole("dialog");
  await expect(sheet.getByRole("link").first()).toBeVisible();
  await setSimulatedKeyboard(page, tight);
  await expect.poll(() => inside(sheet.getByRole("textbox"))).toBe(true);
  await expect.poll(() => inside(sheet.getByRole("link").first())).toBe(true);
});

test("keeps a tablet's dialog above the keyboard @touch", async ({ page, node }) => {
  test.skip((page.viewportSize()?.width ?? 0) < 768, "a phone opens a sheet instead");
  await page.goto(`${node.paperPath}/variables`);
  await page.getByRole("button", { name: "Add variable" }).first().click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("textbox").first().focus();
  await setSimulatedKeyboard(page, KEYBOARD);
  await expect
    .poll(async () => {
      const box = await boxOf(dialog);
      return box.y >= KEYBOARD.top && box.y + box.height <= KEYBOARD.top + KEYBOARD.height;
    })
    .toBe(true);
});

test("puts the dock out of reach while typing, and hands Jump its focus back @phone", async ({
  page,
  node,
}) => {
  await page.goto(node.orgPath);
  const dock = page.getByRole("navigation", { name: "Main", exact: true });
  const jump = dock.getByRole("button", { name: "Jump to server" });
  await page.getByRole("textbox", { name: "Filter projects and servers" }).focus();
  const at = await boxOf(dock.getByRole("link", { name: "Recipes" }));
  await setSimulatedKeyboard(page, KEYBOARD);
  await expect(dock).toBeHidden();
  await page.mouse.click(at.x + at.width / 2, at.y + at.height / 2);
  await expect(page).not.toHaveURL(/recipes/u);
  await setSimulatedKeyboard(page, null);

  await jump.click();
  const sheet = page.getByRole("dialog", { name: "Jump to server" });
  await expect(sheet.getByRole("textbox")).toBeFocused();
  await setSimulatedKeyboard(page, KEYBOARD);
  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();
  await expect(jump).toBeFocused();
});

test("sets a toast the same step above the dock and the unsaved pill, and centres it @phone", async ({
  page,
  node,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", { value: undefined });
    document.execCommand = () => false;
  });
  await page.goto(`${node.orgPath}/settings`);
  const toast = page.locator(".toast-root");
  const clears = async (what: Locator) => {
    await page
      .getByRole("main")
      .getByRole("button", { name: /^Copy organisation ID/u })
      .click();
    await expect(toast).toBeVisible();
    await expect
      .poll(async () => {
        const [above, below] = [await boxOf(toast), await boxOf(what)];
        return [
          Math.round(below.y - above.y - above.height),
          Math.round(above.x + above.width / 2 - below.x - below.width / 2),
        ];
      })
      .toEqual([12, 0]);
  };
  await clears(page.locator("[data-phone-dock]"));
  await page.getByRole("textbox", { name: "Name", exact: true }).fill("Renamed Games");
  await clears(page.getByRole("region", { name: "Unsaved changes" }));
});
