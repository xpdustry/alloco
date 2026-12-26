import { expect, type Locator, type Page } from "@playwright/test";

/**
 * Measure painted sizes and the actual hit areas in a single trip to the browser. Playwright
 * serialises this function, so its helpers live inside it.
 */
function targetIssues(elements: Element[]) {
  // Only a phone has finger-sized controls.
  const coarse =
    matchMedia("(pointer: coarse)").matches &&
    document.documentElement.dataset["shell"] === "phone";
  const radius = coarse ? 21 : 15;

  const filterHeight = (el: Element) => {
    if (el.getAttribute("data-quick-filter") === "lg") return 44;
    if (!coarse) return 32;
    if (el.closest(".header-bar") !== null) return 32;
    return el.closest("[data-chrome-bar], [data-slot=group-head]") === null ? 44 : 36;
  };
  const filterIssues = (el: Element) => {
    const expected = filterHeight(el);
    if (el.getBoundingClientRect().height !== expected) return ["filter height"];
    const input = el.querySelector("input");
    return input?.getBoundingClientRect().height === (coarse ? 44 : expected - 2)
      ? []
      : ["filter input height"];
  };
  const centred = (el: Element) => {
    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    return el.getBoundingClientRect();
  };
  const onScreen = (el: Element) => {
    const rect = el.getBoundingClientRect();
    const inside =
      rect.top >= 0 && rect.bottom <= innerHeight && rect.left >= 0 && rect.right <= innerWidth;
    return inside ? rect : centred(el);
  };
  const edgesClear = (el: Element, rect: DOMRect) => {
    const x = rect.x + rect.width / 2;
    const y = rect.y + rect.height / 2;
    const side = Math.max(radius, rect.width / 2 - 1);
    const hit = (dx: number, dy: number) => el.contains(document.elementFromPoint(x + dx, y + dy));
    return [-1, 1].every((d) => hit(d * side, 0) && hit(0, d * radius));
  };
  const controlIssues = (el: Element) => {
    const name = el.getAttribute("aria-label") ?? el.textContent?.trim() ?? "Compact control";
    if (!el.getAttribute("data-compact-control")) return [`${name}: missing data-compact-control`];
    const rect = onScreen(el);
    if (rect.height !== 32) return [`${name}: height ${rect.height} !== 32`];
    if (el.matches(":disabled, [aria-disabled=true]")) return [];
    // Under the floating dock, someone would scroll before tapping.
    return edgesClear(el, rect) || edgesClear(el, centred(el))
      ? []
      : [`${name}: target edges obstructed`];
  };

  return elements.flatMap((el) =>
    el.hasAttribute("data-quick-filter") ? filterIssues(el) : controlIssues(el),
  );
}

export const expectCompactTarget = async (control: Locator) => {
  await expect(control).toBeVisible();
  await control.scrollIntoViewIfNeeded();
  expect(await control.evaluateAll(targetIssues)).toEqual([]);
};

export const checkCompactControls = async (page: Page) => {
  const controls = page.locator(
    "[data-quick-filter]:visible, [data-compact-control]:visible, [data-compact-toolbar] button:visible",
  );
  await expect.poll(() => controls.evaluateAll(targetIssues)).toEqual([]);
};
