import { type ElementHandle, expect, type Page } from "@playwright/test";

import {
  ANCHORS,
  POPOVER_TRIGGERS,
  popupIssues,
  popupOf,
  settle,
  slide,
  TOOLTIP_TRIGGERS,
  triggerOf,
} from "../popups.ts";
import { waitUntilSettled } from "../visualHelpers.ts";
import { type FleetNode, test } from "./harness.ts";
import { gitScreens, seededScreens } from "./screens.ts";

test.use({ contextOptions: { reducedMotion: "reduce" } });

const orgScreens = async (node: FleetNode) => {
  const { organisations } = await node.call<{
    readonly organisations: ReadonlyArray<{ readonly id: string }>;
  }>("GET", "/api/orgs");
  const org = organisations[0];
  if (org === undefined) throw new Error("The fleet does not have an organisation");
  return [
    ["settings", "/settings"],
    ...["budget", "integrations", "settings", "members", "history"].map(
      (tab) => [`organisation ${tab}`, `/o/${org.id}/${tab}`] as const,
    ),
  ] as const;
};

interface Area {
  readonly screens: (node: FleetNode) => Promise<ReadonlyArray<readonly [string, string]>>;
  /** Popups the probe has to reach, so that it cannot pass by opening nothing. */
  readonly reaches: ReadonlyArray<RegExp>;
}

const fleetScreens = (names: RegExp) => async (node: FleetNode) =>
  (await seededScreens(node)).filter(([name]) => names.test(name));

/** Loading a screen takes most of the time, so an area holds no more than one test has time for. */
const AREAS: Readonly<Record<string, Area>> = {
  "the fleet": {
    screens: fleetScreens(/^(?:fleet|project|recipes)/u),
    reaches: [/^project activity: \d/u],
  },
  "a server": {
    screens: fleetScreens(/^server/u),
    reaches: [/^server: Network breakdown/u],
  },
  "a stopped server and one from Git": {
    screens: async (node) =>
      (await Promise.all([fleetScreens(/^stopped/u)(node), gitScreens(node)])).flat(),
    reaches: [/^git server: Network breakdown/u],
  },
  "the settings": {
    screens: orgScreens,
    reaches: [/^organisation budget: .+ CPU allocation$/u, /^organisation budget: System ports/u],
  },
};

/** What a screen draws once its readings arrive, which is after its spinners have gone. */
const READY: Readonly<Record<string, ReadonlyArray<string>>> = {
  "organisation budget": ['button[aria-label$=" CPU allocation"]', "[data-piece] button"],
  // A new server has no traffic to break down until its second reading.
  "git server": ['button:has-text("Network breakdown")'],
};

type Trigger = ElementHandle;

/** Closes what `trigger` opened. Escape with nothing open would leave a settings page. */
const closeAll = async (page: Page, trigger: Trigger) => {
  const dialogs = page.locator('[role="dialog"], [role="alertdialog"]').filter({ visible: true });
  await trigger.evaluate((element) => {
    if (element instanceof HTMLElement || element instanceof SVGElement) element.blur();
  });
  if ((await dialogs.count()) > 0) await page.keyboard.press("Escape");
  await expect(dialogs).toHaveCount(0);
  await slide(trigger, null);
  await expect.poll(async () => (await popupOf(trigger)) === null).toBe(true);
};

/** Opens one trigger, slides it to each edge and the middle, and says what is wrong each time. */
const checkPopup = async (page: Page, trigger: Trigger, label: string, tooltip: boolean) => {
  if (!(await trigger.evaluate((element) => element.isConnected))) return false;
  await trigger.scrollIntoViewIfNeeded();
  if (tooltip) {
    // A tooltip opens for keyboard focus, which stays wherever its trigger moves.
    await page.keyboard.press("Shift");
    await trigger.focus();
  } else {
    // Some triggers only show under the pointer, below a link that would take a real click.
    await trigger.dispatchEvent("click");
  }
  const opened = await expect
    .poll(async () => (await popupOf(trigger)) !== null, { timeout: 1_000 })
    .toBe(true)
    .then(
      () => true,
      () => false,
    );
  if (!opened) {
    await closeAll(page, trigger);
    return false;
  }
  let live = trigger;
  for (const anchor of ANCHORS) {
    const popup = await popupOf(live);
    const drawn = popup === null ? null : await triggerOf(popup);
    expect(drawn, `${label} stays open at the ${anchor}`).not.toBeNull();
    if (drawn === null) break;
    live = drawn;
    expect(await slide(live, anchor), `${label} slides to the ${anchor}`).toBe(true);
    const moved = await popupOf(live);
    if (moved === null) continue;
    await settle(moved);
    expect.soft(await popupIssues(moved), `${label} at the ${anchor}`).toEqual([]);
  }
  await closeAll(page, live);
  return true;
};

const TRIES = 3;

/**
 * The first visible trigger not tried yet, of a kind not checked yet, looked up afresh: a live
 * reading can draw a trigger again. A kind that opens nothing gets three tries.
 */
const nextKind = async (
  page: Page,
  tooltip: boolean,
  checked: ReadonlySet<string>,
  tries: ReadonlyMap<string, number>,
) => {
  const triggers = await page
    .locator(tooltip ? TOOLTIP_TRIGGERS : POPOVER_TRIGGERS)
    .filter({ visible: true })
    .elementHandles();
  const done = [...checked, ...[...tries].flatMap(([kind, n]) => (n >= TRIES ? [kind] : []))];
  const found = await page.evaluate(
    ([elements, known]) => {
      const tried: WeakSet<Element> = Reflect.get(globalThis, "popupProbeTried") ?? new WeakSet();
      Reflect.set(globalThis, "popupProbeTried", tried);
      for (const [index, each] of elements.entries()) {
        if (!(each instanceof Element) || tried.has(each)) continue;
        // Triggers that differ only in colour, such as one budget segment per project, look alike.
        const kind = [each.tagName, ...each.classList]
          .filter((token) => !/^(?:bg|text|border|ring|fill)-/u.test(token))
          .join(".");
        if (known.includes(kind)) continue;
        tried.add(each);
        const label = each.getAttribute("aria-label") ?? each.textContent?.trim() ?? "";
        return { kind, index, label: label.slice(0, 40) };
      }
      return null;
    },
    [triggers, done] as const,
  );
  const trigger = found === null ? undefined : triggers[found.index];
  return found === null || trigger === undefined ? null : { ...found, trigger };
};

for (const [area, { screens, reaches }] of Object.entries(AREAS)) {
  // One area in Firefox: the same code places every popup.
  const tag = area === "the fleet" ? ["@mobile", "@firefox"] : "@mobile";
  test(
    `keeps every tooltip and popover on ${area} whole and on screen`,
    { tag },
    async ({ page, node }) => {
      test.slow();
      const seen = new Set<string>();
      const tries = new Map<string, number>();
      const opened: Array<string> = [];
      for (const [name, path] of await screens(node)) {
        const land = async () => {
          await page.goto(path);
          await waitUntilSettled(page);
          for (const ready of READY[name] ?? []) {
            await expect(page.locator(ready).first()).toBeVisible({ timeout: 15_000 });
          }
          return page.url();
        };
        const landed = await land();
        for (const tooltip of [true, false]) {
          for (;;) {
            const next = await nextKind(page, tooltip, seen, tries);
            if (next === null) break;
            const label = `${name}: ${next.label}`;
            if (await checkPopup(page, next.trigger, label, tooltip)) {
              seen.add(next.kind);
              opened.push(label);
            } else {
              tries.set(next.kind, (tries.get(next.kind) ?? 0) + 1);
            }
            // Some dialogs go back in history as they close.
            if (page.url() !== landed) await land();
          }
        }
      }
      for (const reach of reaches) {
        expect(
          opened.some((label) => reach.test(label)),
          `opens ${reach.source}`,
        ).toBe(true);
      }
    },
  );
}
