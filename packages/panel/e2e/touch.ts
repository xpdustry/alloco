/**
 * The touch contract: on a touchscreen every visible control a finger can reach answers across 44 px
 * each way through one point (Apple's 44 pt, under Material's 48 dp and well over WCAG 2.2's
 * 24 px), whether it paints that size or extends a compact control's hit area.
 */
import type { Page } from "@playwright/test";

interface TouchMiss {
  readonly region: "sidebar" | "main" | "chrome";
  readonly name: string;
  readonly width: number;
  readonly height: number;
  /** The width and height of the area that answers, through the control's centre. */
  readonly answers: string;
  /** `small` when the area itself falls short, `covered` when a neighbour takes part of it. */
  readonly reason: "small" | "covered";
}

interface TouchReport {
  readonly targets: Readonly<Record<TouchMiss["region"], number>>;
  readonly misses: ReadonlyArray<TouchMiss>;
}

/** Runs in the page: one trip measures every target, scrolling each into view first. */
function probeTargets({ within }: { readonly within?: string | undefined }): TouchReport {
  const controls =
    "a[href], button, input:not([type=hidden]), select, textarea, summary, [role=button], [role=link], [role=tab], [role=menuitem], [role=menuitemcheckbox], [role=menuitemradio], [role=option], [role=checkbox], [role=switch], [role=radio], [role=combobox], [role=slider], [role=treeitem]";
  // 44, less the pixel that sub-pixel layout may round away.
  const span = 43;

  /** What a finger can reach, scrolled into view; `null` for what it cannot. */
  const reachable = (el: HTMLElement) => {
    if (el.closest("[aria-hidden=true], [inert]")) return null;
    if (el.matches(":disabled, [aria-disabled=true]")) return null;
    // WCAG 2.5.8's equivalent exception: another control on the page that meets the size does the same.
    if (el.closest("[data-touch-exempt]")) return null;
    // A permission nobody can change here: the keyboard reads along it, a finger has nothing to press.
    if (el.matches("[data-still]")) return null;
    const style = getComputedStyle(el);
    // A control inside a sentence is WCAG's inline exception: its size is the text's.
    if (style.pointerEvents === "none" || style.display === "inline") return null;
    if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return null;
    const { width, height } = el.getBoundingClientRect();
    if (width < 2 || height < 2) return null;
    // A scroll container's edge may cut the area off: someone would scroll before tapping.
    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    const rect = el.getBoundingClientRect();
    // Still off the screen: parked until focused, like a skip link.
    const off =
      rect.bottom <= 0 || rect.right <= 0 || rect.top >= innerHeight || rect.left >= innerWidth;
    return off ? null : rect;
  };

  const regionOf = (el: HTMLElement) => {
    if (el.closest('[data-slot="sidebar"], [data-sidebar="sidebar"]')) return "sidebar";
    return el.closest("main") ? "main" : "chrome";
  };

  /** The control, or a label that wraps or names it, takes the tap. */
  const ownerOf = (el: HTMLElement) => {
    const label =
      el.closest("label") ??
      (el instanceof HTMLInputElement ? el.labels?.[0] : null) ??
      (el.id ? document.querySelector(`label[for="${CSS.escape(el.id)}"]`) : null);
    return (node: Element | null) =>
      node !== null && (el.contains(node) || (label?.contains(node) ?? false));
  };

  /** Walks out from a point until a tap would land elsewhere, or off the screen. */
  const areaAt = (owns: (node: Element | null) => boolean, x: number, y: number) => {
    let covered = false;
    const reach = (dx: number, dy: number) => {
      for (let step = 1; step < 44; step += 1) {
        const px = x + dx * step;
        const py = y + dy * step;
        if (px < 0 || py < 0 || px >= innerWidth || py >= innerHeight) return step - 1;
        if (owns(document.elementFromPoint(px, py))) continue;
        covered ||= document.elementsFromPoint(px, py).some(owns);
        return step - 1;
      }
      return 44;
    };
    if (!owns(document.elementFromPoint(x, y))) return { across: 0, down: 0, covered: true };
    const across = reach(-1, 0) + 1 + reach(1, 0);
    return { across, down: reach(0, -1) + 1 + reach(0, 1), covered };
  };

  /** The centre first. A row with links laid over it may still have its area elsewhere. */
  const measure = (el: HTMLElement, rect: DOMRect) => {
    const owns = ownerOf(el);
    const centre = areaAt(owns, rect.x + rect.width / 2, rect.y + rect.height / 2);
    const fits = (area: { across: number; down: number }) =>
      area.across >= span && area.down >= span;
    if (fits(centre) || (rect.width <= 44 && rect.height <= 44)) return centre;
    const elsewhere = [0.25, 0.5, 0.75]
      .flatMap((fy) => [0.25, 0.5, 0.75].map((fx) => [fx, fy] as const))
      .map(([fx, fy]) => areaAt(owns, rect.x + rect.width * fx, rect.y + rect.height * fy))
      .find(fits);
    return elsewhere ?? centre;
  };

  const targets = { sidebar: 0, main: 0, chrome: 0 };
  const misses: Array<TouchMiss> = [];
  const scope = within === undefined ? document : document.querySelector(within);
  for (const el of scope?.querySelectorAll<HTMLElement>(controls) ?? []) {
    const rect = reachable(el);
    if (rect === null) continue;
    const region = regionOf(el);
    targets[region] += 1;
    const area = measure(el, rect);
    if (area.across >= span && area.down >= span) continue;
    const name = el.getAttribute("aria-label") ?? el.textContent?.trim().replace(/\s+/gu, " ");
    misses.push({
      region,
      name: (name ?? el.tagName).slice(0, 40),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
      answers: `${area.across}x${area.down}`,
      reason: area.covered ? "covered" : "small",
    });
  }
  return { targets, misses };
}

/** `within` limits the probe to an open popup, whose backdrop covers the page behind it. */
export const probeTouch = (page: Page, options: { readonly within?: string } = {}) =>
  page.evaluate(probeTargets, options);
