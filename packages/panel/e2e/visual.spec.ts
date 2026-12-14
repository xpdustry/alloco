/**
 * Deterministic visual regression checks against the fake node at desktop and portrait widths.
 * Covers overflow, alignment, surface consistency, layout stability, accessible reduced motion,
 * and small stable vector visual round-trips without brittle full-page OS font snapshots.
 */
import { expect, type CDPSession, type Page } from "@playwright/test";

import { panelHref } from "../src/navigation/links.ts";
import {
  assertCleanLayout,
  assertSurfaceConsistency,
  boxOf,
  isCompactViewport,
  seededPlaces,
  setSimulatedKeyboardHeight,
  test,
  waitUntilSettled,
} from "./visualHelpers.ts";

test(
  "keeps core screens overflow-free, aligned, and surface-consistent",
  { tag: "@mobile" },
  async ({ page }) => {
    const places = await seededPlaces(page);
    const routes: ReadonlyArray<readonly [string, string]> = [
      ["home", places.orgPath],
      ["project", places.projectPath],
      ["server-overview", places.serverPath],
      ["server-files", `${places.serverPath}/files`],
      ["server-backups", `${places.serverPath}/backups`],
      ["server-settings", `${places.serverPath}/settings`],
      ["server-network", `${places.serverPath}/network`],
      ["server-access", `${places.serverPath}/access`],
      ["org-members", `${places.orgPath}/members`],
      ["org-roles", `${places.orgPath}/roles`],
      ["org-budget", `${places.orgPath}/budget`],
      ["org-settings", `${places.orgPath}/settings`],
      ["activity", `${places.orgPath}/history`],
      ["recipes", "/recipes"],
      ["account", "/account"],
      ["node-health", "/node"],
      ["node-system", "/node/system"],
      ["node-people", "/node/people"],
      ["not-found", "/missing-visual-route"],
    ];

    for (const [name, path] of routes) {
      await page.goto(path);
      await waitUntilSettled(page);
      await assertCleanLayout(page, name);
      await assertSurfaceConsistency(page, name);
    }

    // Exercise the narrower width class in each project (1024px desktop, 320px portrait phone).
    const narrow = isCompactViewport(page)
      ? { width: 320, height: 710 }
      : { width: 1024, height: 900 };
    await page.setViewportSize(narrow);
    for (const [name, path] of [
      ["narrow-home", places.orgPath],
      ["narrow-server-settings", `${places.serverPath}/settings`],
      ["narrow-org-members", `${places.orgPath}/members`],
      ["narrow-node-system", "/node/system"],
      ["narrow-account", "/account"],
    ] as const) {
      await page.goto(path);
      await waitUntilSettled(page);
      await assertCleanLayout(page, `${name}-${narrow.width}`);
      await assertSurfaceConsistency(page, `${name}-${narrow.width}`);
    }
  },
);

test(
  "preserves layout stability across filter typing, section switches, and dialogs",
  { tag: "@mobile" },
  async ({ page }) => {
    const places = await seededPlaces(page);

    // QuickFilter must not shift vertically when typing reveals the clear button.
    await page.goto(`${places.orgPath}/history`);
    await waitUntilSettled(page);
    const filterInput = page.getByRole("textbox", { name: "Search activity" });
    const filterGroup = filterInput.locator("xpath=ancestor::*[@data-slot='input-group'][1]");
    const emptyBox = await boxOf(filterGroup);
    await filterInput.fill("survival");
    const filledBox = await boxOf(filterGroup);
    expect(
      Math.abs(filledBox.height - emptyBox.height),
      "QuickFilter height stability",
    ).toBeLessThanOrEqual(1);
    await page.getByRole("button", { name: "Clear filter" }).click();
    const clearedBox = await boxOf(filterGroup);
    expect(
      Math.abs(clearedBox.height - emptyBox.height),
      "QuickFilter cleared height",
    ).toBeLessThanOrEqual(1);

    // Server header stays vertically stable across section navigation.
    await page.goto(`${places.serverPath}/settings`);
    await waitUntilSettled(page);
    const heading = page.locator("main h1").first();
    const settingsHeading = await boxOf(heading);
    await page.goto(`${places.serverPath}/network`);
    await waitUntilSettled(page);
    const networkHeading = await boxOf(heading);
    expect(
      Math.abs(networkHeading.y - settingsHeading.y),
      "server heading y stability",
    ).toBeLessThanOrEqual(2);

    // Dialog fits cleanly inside viewport and stays above a simulated mobile keyboard.
    await page.goto(`${places.serverPath}/access`);
    await waitUntilSettled(page);
    await page.getByRole("button", { name: "Invite", exact: true }).first().click();
    const dialog = page.getByRole("dialog").first();
    await expect(dialog).toBeVisible();
    // Visibility precedes the end of the opening zoom. Wait for the final bounds,
    // including the translate transform used to centre the dialog.
    await dialog.evaluate(async (el) => {
      await Promise.all(el.getAnimations().map((animation) => animation.finished));
    });
    const viewport = page.viewportSize()!;
    const dialogBox = await boxOf(dialog);
    expect(dialogBox.x).toBeGreaterThanOrEqual(0);
    expect(dialogBox.y).toBeGreaterThanOrEqual(0);
    expect(dialogBox.x + dialogBox.width).toBeLessThanOrEqual(viewport.width + 1);
    expect(dialogBox.y + dialogBox.height).toBeLessThanOrEqual(viewport.height + 1);

    if (isCompactViewport(page)) {
      await page.setViewportSize({ width: 320, height: 710 });
      await waitUntilSettled(page);
      await setSimulatedKeyboardHeight(page, 450);
      await expect(page.locator("html")).toHaveCSS("--visible-height", "450px");
      await waitUntilSettled(page);
      const keyboardDialogBox = await boxOf(dialog);
      expect(keyboardDialogBox.y + keyboardDialogBox.height).toBeLessThanOrEqual(450.5);
      await setSimulatedKeyboardHeight(page, null);
    }
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
  },
);

test("distinguishes dock focus from the selected page in forced colours @mobile", async ({
  page,
}) => {
  test.skip(!isCompactViewport(page), "the dock is mobile only");
  await page.goto("/");
  const dock = page.getByRole("navigation", { name: "Main", exact: true });
  const fleet = dock.getByRole("link", { name: "Fleet" });
  const activity = dock.getByRole("link", { name: "Activity" });
  await fleet.focus();
  await page.keyboard.press("Tab");
  await expect(activity).toBeFocused();
  await expect(activity).toHaveCSS("outline-style", "solid");
  await expect(activity).toHaveCSS("outline-width", "2px");
  const gap = await dock.evaluate((nav) => {
    const pill = nav.querySelector("[data-destinations]")?.getBoundingClientRect();
    const jump = nav.querySelector("button")?.getBoundingClientRect();
    if (!pill || !jump) return false;
    const target = document.elementFromPoint(
      (pill.right + jump.left) / 2,
      jump.top + jump.height / 2,
    );
    return target !== null && !nav.contains(target);
  });
  expect(gap).toBe(true);
  await page.emulateMedia({ forcedColors: "active" });
  await expect(activity).toHaveCSS("outline-style", "dashed");
  await expect(fleet).toHaveAttribute("aria-current", "page");
  await expect(fleet).toHaveCSS("outline-style", "solid");
  await page.keyboard.press("Tab");
  await expect(dock.getByRole("button", { name: "Jump to server" })).toHaveCSS(
    "outline-style",
    "solid",
  );
});

const watchLayout = async (page: Page) => {
  await page.addInitScript(() => {
    const shifts: Array<number> = [];
    Object.assign(window, { shifts });
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) if ("value" in entry) shifts.push(Number(entry.value));
    }).observe({ type: "layout-shift", buffered: true });
  });
};

const expectStableLayout = async (page: Page) => {
  const moved = await page.evaluate(() =>
    (window as unknown as { shifts: ReadonlyArray<number> }).shifts.reduce((a, b) => a + b, 0),
  );
  expect(moved, "cumulative layout shift").toBeLessThan(0.01);
};

test("keeps a short project link stable while counts and readings arrive @mobile", async ({
  page,
}) => {
  const { projectPath } = await seededPlaces(page);
  await watchLayout(page);
  await page.route("**/v1/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    const delay = pathname.endsWith("/projects")
      ? 350
      : pathname.endsWith("/units")
        ? 550
        : pathname.endsWith("/volumes")
          ? 750
          : 0;
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    await route.continue();
  });
  await page.goto(panelHref(projectPath));
  const servers = page.getByRole("region", { name: "Servers" });
  const paper = servers.getByRole("link", { name: "paper", exact: true });
  await expect(paper).toBeVisible();
  await waitUntilSettled(page);
  const position = await boxOf(paper);
  await expect(servers.getByRole("button", { name: /^Network,/u })).toContainText(/B\/s/u, {
    timeout: 15000,
  });
  await waitUntilSettled(page);
  expect((await boxOf(paper)).y).toBe(position.y);
  await expectStableLayout(page);
  await page.unrouteAll({ behavior: "wait" });
});

test("lands on Fleet in one step, however late each read answers @mobile", async ({ page }) => {
  test.skip(!isCompactViewport(page), "the desktop home keeps its tiles");
  await watchLayout(page);
  let reads = 0;
  await page.route("**/v1/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname.includes("events")) return route.continue();
    reads += 1;
    const late = 100 + ((reads * 137) % 300);
    const answer = await route.fetch();
    // A server that needs attention adds an incident and opens its project: the worst case.
    const body = pathname.endsWith("/units")
      ? (await answer.text()).replace('"observedState":"running"', '"observedState":"halted"')
      : await answer.body();
    await new Promise((resolve) => setTimeout(resolve, late));
    await route.fulfill({ response: answer, body });
  });
  await page.goto("/");
  const incidents = page.getByRole("region", { name: "Incidents" });
  await expect(incidents.getByRole("link")).toHaveCount(1);
  await expect(page.getByRole("link", { name: "Open survival", exact: true })).toBeVisible();
  await waitUntilSettled(page);
  await expectStableLayout(page);
  await page.unrouteAll({ behavior: "wait" });
});

test("keeps what was typed when the organisation is confirmed late @mobile", async ({ page }) => {
  test.skip(!isCompactViewport(page), "only the phone starts before the list answers");
  const places = await seededPlaces(page);
  let confirm = () => {};
  const held = new Promise<void>((resolve) => (confirm = resolve));
  await page.route("**/v1/orgs", async (route) => {
    await held;
    await route.continue();
  });
  // A page in the organisation remembers it, so "/" opens it before the list has answered.
  await page.goto(places.orgPath);
  await waitUntilSettled(page);
  await expect(page.getByRole("heading", { name: places.orgName, level: 1 })).toBeVisible();
  await page.goto("/");
  const filter = page.getByRole("textbox", { name: "Filter projects and servers" });
  await filter.fill("pap");
  const answered = page.waitForResponse("**/v1/orgs");
  confirm();
  await answered;
  await waitUntilSettled(page);
  await expect(filter).toHaveValue("pap");
  await expect(filter).toBeFocused();
});

test("spans the page with the lost connection, below which it moves as one @mobile", async ({
  page,
  context,
}) => {
  test.skip(!isCompactViewport(page), "desktop shows a pill in its bar");
  const places = await seededPlaces(page);
  await page.goto(places.orgPath);
  await waitUntilSettled(page);
  await context.setOffline(true);
  const strip = page.getByRole("status").filter({ hasText: "Offline" });
  await expect(strip).toBeVisible();
  const box = await boxOf(strip);
  expect([box.x, box.y, box.width]).toEqual([0, 0, page.viewportSize()!.width]);
  await context.setOffline(false);
  await expect(strip).toHaveCount(0);
});

test("aligns budget amounts with the rail and centres Unlimited below @mobile", async ({
  page,
}) => {
  const places = await seededPlaces(page);
  if (isCompactViewport(page)) await page.setViewportSize({ width: 360, height: 800 });
  await page.goto(places.orgPath + "/budget");
  await page.getByRole("button", { name: "Edit budget", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Edit budget" });
  await expect(dialog).toBeVisible();
  await waitUntilSettled(page);
  for (const name of ["CPU", "Memory", "Disk"]) {
    const row = dialog.getByRole("group", { name, exact: true });
    const bounds = await boxOf(row);
    const rail = await boxOf(row.locator('[data-slot="resource-rail"]'));
    const amount = await boxOf(row.getByRole("spinbutton"));
    const choice = await boxOf(row.locator("label").filter({ hasText: "Unlimited" }));
    expect(Math.abs(rail.y + rail.height / 2 - amount.y - amount.height / 2)).toBeLessThan(1);
    expect(choice.y).toBeGreaterThanOrEqual(amount.y + amount.height);
    expect(Math.abs(choice.x + choice.width / 2 - bounds.x - bounds.width / 2)).toBeLessThan(1);
  }
});

test("centres resource labels on their ticks @mobile", async ({ page }) => {
  const places = await seededPlaces(page);
  if (isCompactViewport(page)) await page.setViewportSize({ width: 320, height: 640 });
  await page.goto(places.orgPath + "/budget");
  await page.getByRole("button", { name: "Edit budget", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Edit budget" });
  const ticks = dialog.locator('[data-slot="resource-tick"]');
  const stops = dialog.locator('[data-slot="resource-stops"] button');
  await expect(stops.first()).toBeVisible();
  await expect(stops).toHaveCount(await ticks.count());
  for (const [index, stop] of (await stops.all()).entries()) {
    if (!(await stop.isVisible())) continue;
    const label = await boxOf(stop);
    const tick = await boxOf(ticks.nth(index));
    expect(
      Math.abs(label.x + label.width / 2 - (tick.x + tick.width / 2)),
      await stop.innerText(),
    ).toBeLessThan(0.5);
  }
});

test("Unlimited keeps a precise limit visible and restores it @mobile", async ({ page }) => {
  const places = await seededPlaces(page);
  if (isCompactViewport(page)) await page.setViewportSize({ width: 320, height: 640 });
  await page.goto(places.orgPath + "/budget");
  await page.getByRole("button", { name: "Edit budget", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Edit budget" });
  const cpu = dialog.getByRole("spinbutton", { name: "CPU" });
  const slider = dialog.getByRole("slider", { name: "CPU" });
  const toggle = dialog.getByRole("checkbox", { name: "Unlimited" }).first();
  await toggle.uncheck();
  await cpu.fill("3.25");
  await cpu.blur();
  await waitUntilSettled(page);
  const position = await boxOf(cpu);
  const thumb = dialog.locator('[data-slot="resource-thumb"]').first();
  const x = (await boxOf(thumb)).x;
  await toggle.check();
  await expect(cpu).toBeVisible();
  await expect(cpu).toBeDisabled();
  await expect(cpu).toHaveValue("3.25");
  await expect(slider).toHaveAttribute("aria-valuetext", "Unlimited");
  await waitUntilSettled(page);
  expect((await boxOf(cpu)).x).toBeCloseTo(position.x);
  expect((await boxOf(thumb)).x).toBeCloseTo(x);
  await toggle.uncheck();
  await expect(cpu).toBeEnabled();
  await expect(cpu).toHaveValue("3.25");
  await expect(slider).toHaveAttribute("aria-valuetext", "3.25 cores");
});

const touchOn =
  (session: CDPSession) =>
  (type: "touchStart" | "touchMove" | "touchEnd", x = 0, y = 0) =>
    session.send("Input.dispatchTouchEvent", {
      type,
      touchPoints: type === "touchEnd" ? [] : [{ x, y }],
    });

test("scrolling over the CPU slider preserves the budget @mobile", async ({ page }) => {
  test.skip(!isCompactViewport(page), "requires touch input");
  const places = await seededPlaces(page);
  await page.setViewportSize({ width: 320, height: 480 });
  await page.goto(places.orgPath + "/budget");
  await page.getByRole("button", { name: "Edit budget", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Edit budget" });
  const range = dialog.getByRole("slider", { name: "CPU" });
  const amount = dialog.getByRole("spinbutton", { name: "CPU" });
  const unlimited = dialog.getByRole("checkbox", { name: "Unlimited" }).first();
  const viewport = dialog.locator("[data-slot=scroll-area-viewport]").first();
  const session = await page.context().newCDPSession(page);
  const touch = touchOn(session);
  try {
    await unlimited.uncheck();
    for (const value of ["2", "3", "Unlimited"]) {
      if (value === "Unlimited") await unlimited.check();
      else await amount.fill(value);
      await viewport.evaluate((el) => {
        el.scrollTop = 0;
      });
      const box = await boxOf(range);
      const x = box.x + box.width * 0.25;
      const y = box.y + box.height / 2;
      await touch("touchStart", x, y);
      for (const up of [10, 25, 40, 55, 70]) await touch("touchMove", x, y - up);
      await touch("touchEnd");
      await expect.poll(() => viewport.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
      if (value === "Unlimited") await expect(unlimited).toBeChecked();
      else await expect(amount).toHaveValue(value);
    }
    await range.tap({ position: { x: 8, y: 16 } });
    await expect(unlimited).not.toBeChecked();
    await expect(amount).toHaveValue("0.25");
  } finally {
    await session.detach();
  }
});

test.describe("in motion", () => {
  test.use({ reducedMotion: "no-preference" });

  test("scrolls a project's servers into view as they open @mobile", async ({ page }) => {
    test.skip(!isCompactViewport(page), "desktop projects do not unfold");
    await page.setViewportSize({ width: 390, height: 420 });
    await page.goto("/");
    const project = page.getByRole("main").getByRole("button", { name: /^survival\b/u });
    await waitUntilSettled(page);
    if ((await project.getAttribute("aria-expanded")) === "true") await project.click();
    await expect(project).toHaveAttribute("aria-expanded", "false");
    await project.click();
    const paper = page.getByRole("link", { name: /^paper\b/u });
    await expect(paper).toBeInViewport({ ratio: 1 });
    const dock = await boxOf(page.getByRole("navigation", { name: "Main", exact: true }));
    await expect
      .poll(async () => {
        const row = await boxOf(paper);
        return row.y + row.height;
      })
      .toBeLessThanOrEqual(dock.y);
    await expect(project).toBeInViewport();
  });

  test("slides deeper screens in from the right and back from the left @mobile", async ({
    page,
  }) => {
    test.skip(!isCompactViewport(page), "desktop keeps its frame");
    await page.addInitScript(() => {
      const slides: Array<string> = [];
      Object.assign(window, { slides });
      const animate: Element["animate"] = Reflect.get(Element.prototype, "animate");
      Element.prototype.animate = function (frames, options) {
        const first = Array.isArray(frames) ? frames[0]?.["translate"] : undefined;
        if (typeof first === "string") slides.push(first);
        return animate.call(this, frames, options);
      };
    });
    const places = await seededPlaces(page);
    await page.goto(places.projectPath);
    await waitUntilSettled(page);
    await page.getByRole("main").getByRole("link", { name: "paper", exact: true }).click();
    await expect(page.getByRole("heading", { name: "paper", level: 1 })).toBeVisible();
    await page.goBack();
    await expect(page.getByRole("heading", { name: "survival", level: 1 })).toBeVisible();
    const slides = await page.evaluate(
      () => (window as unknown as { slides: ReadonlyArray<string> }).slides,
    );
    expect(slides).toEqual(["1.5rem 0", "-1.5rem 0"]);
  });

  test("keeps a chart's reading where a finger left it @mobile", async ({ page }) => {
    test.skip(!isCompactViewport(page), "a mouse hovers instead");
    const places = await seededPlaces(page);
    await page.goto(places.projectPath);
    await page.getByRole("main").getByRole("link", { name: "paper", exact: true }).click();
    const chart = page.getByRole("img", { name: /^CPU usage/u });
    const tip = page.locator("[data-slot=chart-tip]");
    const stamp = tip.locator("div").first();
    const session = await page.context().newCDPSession(page);
    const touch = touchOn(session);

    // Both an hour at rest and a live minute, whose clock never stops.
    for (const range of ["1h", "1m"]) {
      await page.getByRole("combobox", { name: "Time range" }).click();
      await page.getByRole("option", { name: range, exact: true }).click();
      await expect(chart).toBeVisible({ timeout: 15_000 });
      const box = await boxOf(chart);
      const y = box.y + box.height / 2;
      const clears = async (finger: number) => {
        const shown = await boxOf(tip);
        expect(shown.y + shown.height, "the reading clears the finger").toBeLessThan(finger);
        expect(shown.x).toBeGreaterThanOrEqual(0);
        expect(shown.x + shown.width).toBeLessThanOrEqual(page.viewportSize()!.width);
      };
      await touch("touchStart", box.x + box.width - 60, y);
      await touch("touchMove", box.x + box.width - 30, y);
      await clears(box.y);
      await touch("touchMove", box.x + box.width - 4, y - 50);
      await expect.poll(async () => (await boxOf(tip)).y).toBeLessThan(y - 100);
      await clears(y - 50);
      await touch("touchEnd");
      await expect(tip).toHaveCount(1);
      const at = (await stamp.textContent()) ?? "";
      await clears(box.y);

      if (range === "1m") {
        // The picked sample moves left with the line rather than sliding along it.
        const marker = chart.locator(":scope > div").last();
        const left = () =>
          marker.evaluate((node: HTMLElement) => Number.parseFloat(node.style.left));
        const from = await left();
        await expect.poll(left).toBeLessThan(from);
      }

      // A scroll that starts on another chart is not a press on it.
      const other = await boxOf(page.getByRole("img", { name: /^Network I\/O/u }));
      const scroller = page.locator("main [data-slot=scroll-area-viewport]").first();
      await touch("touchStart", other.x + 60, other.y + 20);
      for (const up of [10, 25, 40, 55]) await touch("touchMove", other.x + 60, other.y + 20 - up);
      await touch("touchEnd");
      await scroller.evaluate((node) => node.scrollTo({ top: 0, behavior: "instant" }));
      await expect(stamp).toHaveText(at);

      // A finger that strays upwards still reads the chart it is on, and the old pick stays gone.
      for (const name of [/^Memory usage/u, /^CPU usage/u]) {
        const next = await boxOf(page.getByRole("img", { name }));
        const before = await tip.textContent();
        await touch("touchStart", next.x + 40, next.y + 22);
        for (const by of [8, 18, 30, 45, 60])
          await touch("touchMove", next.x + 40 + by, next.y + 22 - by * 1.2);
        await touch("touchEnd");
        await expect(tip).toHaveCount(1);
        await expect(tip).toContainText(name.source.includes("Memory") ? "Memory" : "CPU");
        await expect(tip).not.toHaveText(before ?? "");
        expect(await scroller.evaluate((node) => node.scrollTop)).toBe(0);
      }

      await page.getByRole("main").getByRole("heading", { level: 1 }).tap();
      await expect(tip).toHaveCount(0);
    }
  });
});

test(
  "honours reduced motion and keeps small vector brand visuals stable",
  { tag: "@mobile" },
  async ({ page }) => {
    const places = await seededPlaces(page);
    await page.goto(places.orgPath);
    await waitUntilSettled(page);

    if (isCompactViewport(page)) {
      // Open the mobile sidebar sheet and verify reduced-motion disables slide transitions.
      await page.goto("/account");
      await waitUntilSettled(page);
      await page.getByRole("button", { name: "Toggle Sidebar" }).click();
      const sheet = page.locator('[data-slot="sidebar"][data-mobile="true"]');
      await expect(sheet).toBeVisible();
      const sheetMotion = await sheet.evaluate((node) => {
        const style = getComputedStyle(node);
        return { property: style.transitionProperty, duration: style.transitionDuration };
      });
      expect(sheetMotion.property === "none" || sheetMotion.duration === "0s").toBe(true);

      const logo = sheet.locator('[data-slot="alloco-logo"]');
      await expect(logo).toBeVisible();
      const brandColors = await logo.evaluate((node) =>
        [...node.querySelectorAll('[data-part="mark"] path')].map(
          (path) => getComputedStyle(path).fill,
        ),
      );
      expect(brandColors).toEqual([
        "rgb(250, 248, 245)",
        "rgb(255, 160, 189)",
        "rgb(74, 222, 128)",
      ]);

      await page.keyboard.press("Escape");
      await expect(sheet).toBeHidden();
      return;
    }

    // Desktop: verify sidebar & wordmark respect reduced motion and round-trip identically.
    const sidebarGap = page.locator('[data-slot="sidebar-gap"]');
    const sidebarContainer = page.locator('[data-slot="sidebar-container"]');
    await expect(sidebarGap).toBeAttached();
    await expect(sidebarContainer).toBeVisible();
    const motion = await page.evaluate(() => {
      const disabled = (selector: string) => {
        const node = document.querySelector<HTMLElement>(selector);
        if (node === null) return false;
        const style = getComputedStyle(node);
        return style.transitionProperty === "none" || style.transitionDuration === "0s";
      };
      return {
        gap: disabled('[data-slot="sidebar-gap"]'),
        container: disabled('[data-slot="sidebar-container"]'),
        logo: disabled('[data-slot="alloco-logo"]'),
      };
    });
    expect(motion).toEqual({ gap: true, container: true, logo: true });

    // Small non-text SVG visual stability: wordmark round-trip open -> collapsed -> open.
    const logo = page.locator('[data-slot="alloco-logo"]').first();
    await expect(logo).toHaveAttribute("data-open", "true");
    const openBox = await boxOf(logo);
    expect(Math.abs(openBox.width / openBox.height - 246 / 64)).toBeLessThan(0.15);
    const openBefore = await logo.screenshot({ animations: "disabled" });

    const toggle = page.getByRole("button", { name: "Toggle Sidebar" });
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(logo).toHaveAttribute("data-open", "false");
    const collapsedBox = await boxOf(logo);
    expect(Math.abs(collapsedBox.width - collapsedBox.height)).toBeLessThanOrEqual(2);

    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(logo).toHaveAttribute("data-open", "true");
    await waitUntilSettled(page);
    const openAfter = await logo.screenshot({ animations: "disabled" });
    expect(
      Buffer.compare(openBefore, openAfter),
      "wordmark pixels match after sidebar round-trip",
    ).toBe(0);

    // Verify dialog & command palette overlays suppress animations under reduced motion.
    await page
      .locator("header")
      .getByRole("button", { name: /^Search/u })
      .click();
    const dialogContent = page.locator('[data-slot="dialog-content"]').first();
    await expect(dialogContent).toBeVisible();
    const dialogAnim = await dialogContent.evaluate((node) => getComputedStyle(node).animationName);
    expect(dialogAnim).toBe("none");
    await page.keyboard.press("Escape");
    await expect(dialogContent).toBeHidden();
  },
);
