import { expect, type Locator, type Page } from "@playwright/test";

/** Measure painted sizes and the actual hit areas in a single trip to the browser. */
function targetIssues(elements: Element[]) {
  const narrow = matchMedia("(width < 48rem)").matches;
  const touch = narrow || matchMedia("(any-pointer: coarse)").matches;
  const radius = touch ? 21 : 15;
  return elements.flatMap((el) => {
    if (el.hasAttribute("data-quick-filter")) {
      const expected = el.getAttribute("data-quick-filter") === "lg" ? 44 : narrow ? 40 : 32;
      const input = el.querySelector("input");
      if (el.getBoundingClientRect().height !== expected) return ["filter height"];
      return input?.getBoundingClientRect().height === (touch ? 44 : expected - 2)
        ? []
        : ["filter input height"];
    }
    const name = el.getAttribute("aria-label") ?? el.textContent?.trim() ?? "Compact control";
    if (!el.getAttribute("data-compact-control")) return [`${name}: missing data-compact-control`];
    let rect = el.getBoundingClientRect();
    if (rect.top < 0 || rect.bottom > innerHeight || rect.left < 0 || rect.right > innerWidth) {
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      rect = el.getBoundingClientRect();
    }
    if (rect.height !== 32) return [`${name}: height ${rect.height} !== 32`];
    if (el.matches(":disabled, [aria-disabled=true]")) return [];
    const x = rect.x + rect.width / 2;
    const y = rect.y + rect.height / 2;
    const side = Math.max(radius, rect.width / 2 - 1);
    const hit = (dx: number, dy: number) => el.contains(document.elementFromPoint(x + dx, y + dy));
    return [-1, 1].every((d) => hit(d * side, 0) && hit(0, d * radius))
      ? []
      : [`${name}: target edges obstructed`];
  });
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
