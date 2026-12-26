/** Presses controls in place, and names what shows or shifts at once instead of moving. */
import type { Locator, Page } from "@playwright/test";

/** Smaller than this is a hint, a badge or an error at a field. */
const BLOCK_PX = 24;

/** What acts where it stands. A link, a menu or a picker leads elsewhere. */
const CONTROLS = [
  "button[aria-pressed]",
  "button[aria-expanded]:not([aria-haspopup], [role])",
  "button:not([aria-haspopup], [aria-pressed], [aria-expanded], [role], [type=submit])",
  "[role=radio]",
  "[role=switch]",
  "[role=checkbox]",
].join(", ");

/** Leaves the page, asks the node to act, shows errors, or shuts what is being checked. */
const ELSEWHERE =
  /^(?:close|cancel|done|copy|reload|retry|refresh|start|stop|restart|test|check|scan|generate|create|save|reset|download|open|review|pick free|show|hide|sort)\b/iu;

interface Pressed {
  readonly said: string;
  readonly shown: ReadonlyArray<string>;
}

const pressing = async (
  root: Element,
  options: { controls: string; elsewhere: string; seen: ReadonlyArray<string>; block: number },
): Promise<{ key: string; pressed: Pressed } | null> => {
  const elsewhere = new RegExp(options.elsewhere, "iu");
  const nameOf = (element: Element) =>
    (element.getAttribute("aria-label") ?? element.textContent ?? "").trim().slice(0, 50);
  // Rows that look alike act alike, and a wizard's button acts anew on each step.
  const keyOf = (element: Element) =>
    `${root.querySelector("[aria-current=step]")?.textContent ?? ""}|${nameOf(element).replace(/[\d–.,-]+/gu, "#")}|${element.getAttribute("role")}|${element.getAttribute("aria-pressed") ?? element.getAttribute("aria-checked") ?? element.getAttribute("aria-expanded")}`;
  const control = [...root.querySelectorAll<HTMLElement>(options.controls)].find(
    (each) =>
      each.checkVisibility({ visibilityProperty: true }) &&
      !each.matches(":disabled, [aria-disabled=true]") &&
      each.closest("[inert], [aria-hidden=true], nav, [data-slot=dialog-footer]") === null &&
      !elsewhere.test(nameOf(each)) &&
      !options.seen.includes(keyOf(each)),
  );
  if (control === undefined) return null;
  const key = keyOf(control);
  const said = nameOf(control);

  const waiting = new Set<Element>();
  const changes = new MutationObserver((records) => {
    for (const { type, target, addedNodes } of records)
      for (const node of type === "attributes" ? [target] : addedNodes)
        if (node instanceof Element && !node.hasAttribute("hidden")) waiting.add(node);
  });
  changes.observe(root, { childList: true, subtree: true, attributeFilter: ["hidden"] });
  const moves = (element: Element) => {
    for (let at: Element | null = element; at !== null; at = at.parentElement)
      if (at.getAnimations().length > 0) return true;
    return false;
  };
  /** How much of it shows, inside whatever cuts it. */
  const shownOf = (element: Element) => {
    let { top, bottom } = element.getBoundingClientRect();
    for (let at = element.parentElement; at !== null && at !== root; at = at.parentElement) {
      if (getComputedStyle(at).overflowY === "visible") continue;
      const box = at.getBoundingClientRect();
      top = Math.max(top, box.top);
      bottom = Math.min(bottom, box.bottom);
    }
    return bottom - top;
  };
  const shown: Array<string> = [];
  // The outermost one: a list that scrolls inside a dialog may go with its last row.
  let scroller: Element | null = null;
  for (let at: Element | null = control; at !== null; at = at === root ? null : at.parentElement)
    if (/auto|scroll/u.test(getComputedStyle(at).overflowY)) scroller = at;
  /** Without the room the page keeps below itself for what floats there. */
  const tallOf = () => {
    if (scroller === null) return 0;
    const screen = scroller.querySelector("[data-screen]");
    return (
      scroller.scrollHeight -
      (screen === null ? 0 : Number.parseFloat(getComputedStyle(screen).paddingBottom))
    );
  };
  const isMoving = () =>
    document
      .getAnimations()
      .some(
        ({ effect }) =>
          effect instanceof KeyframeEffect &&
          effect.target !== null &&
          root.contains(effect.target) &&
          effect.getComputedTiming().iterations !== Infinity,
      );
  let tall = tallOf();
  const noteJump = () => {
    const by = tallOf() - tall;
    tall += by;
    // What says why it shows at once may push what follows.
    if ([...waiting].some((each) => each.closest("[data-instant]") !== null)) return;
    if (Math.abs(by) >= options.block && !isMoving() && root.isConnected && tall > 0)
      shown.push(`everything below jumped by ${Math.round(by)}px`);
  };
  /** Whether it needs no more watching. */
  const isKnown = (element: Element) => {
    const { display } = getComputedStyle(element);
    // A box without layout of its own shows through its children.
    if (display === "contents") for (const child of element.children) waiting.add(child);
    if (
      !element.isConnected ||
      /^(?:inline|none|contents)/u.test(display) ||
      element.matches("button, svg *")
    )
      return true;
    if (moves(element)) return true;
    if (shownOf(element) < options.block) return false;
    const exempt = element.closest("[data-instant]")?.getAttribute("data-instant");
    const words = (element.textContent ?? "").trim().slice(0, 40);
    if (exempt === "") shown.push(`“${words}” has a data-instant without a reason`);
    if (exempt === undefined) shown.push(`“${words}” shows at once`);
    return true;
  };
  control.focus({ preventScroll: true });
  control.click();
  for (let quiet = 0, frame = 0; quiet < 4 && frame < 60; frame += 1) {
    await new Promise(requestAnimationFrame);
    const moving = globalThis.stepAnimations(50);
    noteJump();
    for (const element of waiting) if (isKnown(element)) waiting.delete(element);
    globalThis.stepAnimations(0);
    quiet = moving ? 0 : quiet + 1;
  }
  changes.disconnect();
  if (root.isConnected && [document.body, root].includes(document.activeElement ?? root))
    shown.push("the focus is lost");
  return { key, pressed: { said: said, shown } };
};

/** Presses one control of each kind under `root`, also those that the others bring. */
export const pressEach = async (page: Page, root: Locator, most: number) => {
  const seen: Array<string> = [];
  const pressed: Array<Pressed> = [];
  const dialogs = page.locator('[role="dialog"], [role="alertdialog"]');
  const open = await dialogs.count();
  while (pressed.length < most) {
    const next = await root.evaluate(pressing, {
      controls: CONTROLS,
      elsewhere: ELSEWHERE.source,
      seen,
      block: BLOCK_PX,
    });
    if (next === null) break;
    seen.push(next.key);
    pressed.push(next.pressed);
    if ((await dialogs.count()) > open) {
      await page.keyboard.press("Escape");
      await dialogs.nth(open).waitFor({ state: "detached" });
    }
  }
  return pressed;
};
