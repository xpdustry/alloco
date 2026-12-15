import { expect, type Locator, type Page } from "@playwright/test";

/** Test the rendered target, including the otherwise invisible area facing adjacent actions. */
export const expectCompactTarget = async (control: Locator) => {
  await expect(control).toBeVisible();
  await expect(control).toHaveAttribute("data-compact-control", /.+/u);
  await control.scrollIntoViewIfNeeded();
  const result = await control.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const x = rect.x + rect.width / 2;
    const y = rect.y + rect.height / 2;
    const touch = matchMedia("(width < 48rem), (any-pointer: coarse)").matches;
    const disabled = element.matches(":disabled, [aria-disabled=true]");
    const hit = (dx: number, dy: number) =>
      element.contains(document.elementFromPoint(x + dx, y + dy));
    const radius = touch ? 21 : 15;
    const side = Math.max(radius, rect.width / 2 - 1);
    return {
      name: element.getAttribute("aria-label") ?? element.textContent,
      height: rect.height,
      edges:
        disabled ||
        [-1, 1].every((direction) => hit(direction * side, 0) && hit(0, direction * radius)),
    };
  });
  expect(result, result.name ?? "Compact control").toMatchObject({ height: 32, edges: true });
};

/** New instances automatically participate in every route that runs the surface checks. */
export const checkCompactControls = async (page: Page) => {
  for (const group of await page.locator("[data-quick-filter]:visible").all()) {
    const expected = await group.evaluate((el) => {
      if (el.getAttribute("data-quick-filter") === "lg") return 44;
      return matchMedia("(width < 48rem)").matches ? 40 : 32;
    });
    await expect(group).toHaveCSS("height", `${expected}px`);
    const touch = await group.evaluate(
      () => matchMedia("(width < 48rem), (any-pointer: coarse)").matches,
    );
    await expect(group.locator("input")).toHaveCSS("height", `${touch ? 44 : expected - 2}px`);
  }
  const controls = page.locator(
    "[data-compact-control]:visible, [data-compact-toolbar] button:visible",
  );
  for (const control of await controls.all()) await expectCompactTarget(control);
};
