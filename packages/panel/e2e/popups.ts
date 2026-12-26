import type { ElementHandle } from "@playwright/test";

export const TOOLTIP_TRIGGERS = "[data-tooltip-trigger]:not([disabled], [data-trigger-disabled])";
export const POPOVER_TRIGGERS = '[aria-haspopup="dialog"]:not([disabled])';

export type Anchor = "start" | "middle" | "end";

export const ANCHORS: ReadonlyArray<Anchor> = ["start", "middle", "end"];

/**
 * The popup `trigger` opened, once it shows: the popover it controls, or else the one open tooltip,
 * which does not always name its trigger.
 */
export const popupOf = async (trigger: ElementHandle) =>
  (
    await trigger.evaluateHandle((element) => {
      if (!(element instanceof Element)) return null;
      const PLACED = '[style*="--transform-origin"] > [data-open]';
      const controlled = document.getElementById(element.getAttribute("aria-controls") ?? "");
      if (controlled?.matches(PLACED) === true) return controlled;
      if (!element.hasAttribute("data-popup-open")) return null;
      const open = [...document.querySelectorAll(PLACED)];
      return open.length === 1 ? (open[0] ?? null) : null;
    })
  ).asElement();

/**
 * The trigger of an open `popup` as drawn now: a live reading can draw the trigger again while the
 * popup stays open.
 */
export const triggerOf = async (popup: ElementHandle) =>
  (
    await popup.evaluateHandle((element) => {
      if (!(element instanceof Element)) return null;
      const controller = element.id === "" ? null : `[aria-controls="${CSS.escape(element.id)}"]`;
      return (
        (controller === null ? null : document.querySelector(controller)) ??
        document.querySelector("[data-tooltip-trigger][data-popup-open]")
      );
    })
  ).asElement();

/** Waits until `popup` has stopped moving in. */
export const settle = (popup: ElementHandle) =>
  popup.evaluate(async (each) => {
    if (each instanceof Element) await Promise.all(each.getAnimations().map((a) => a.finished));
  });

/**
 * Slides `trigger` to the viewport's left edge, middle or right edge, halfway down, and says whether
 * it got there. An offset moves it inside a container that holds fixed descendants too, and the kit
 * follows the anchor. `translate` does not move an inline box, so an inline trigger moves relative.
 */
export const slide = (trigger: ElementHandle, anchor: Anchor | null) =>
  trigger.evaluate(async (element, at) => {
    if (!(element instanceof HTMLElement || element instanceof SVGElement)) return false;
    const moves = ["translate", "position", "left", "top", "transition"];
    for (const name of moves) element.style.removeProperty(name);
    if (at === null) return true;
    element.style.setProperty("transition", "none", "important");
    const frame = () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
    const inline = getComputedStyle(element).display === "inline";
    if (inline) element.style.setProperty("position", "relative", "important");
    const width = document.documentElement.clientWidth;
    const target = () => {
      const box = element.getBoundingClientRect();
      const left = at === "start" ? 0 : at === "end" ? width - box.width : (width - box.width) / 2;
      return { left, top: (window.innerHeight - box.height) / 2 };
    };
    // Moving a trigger can scroll a box that clips it, so correct the offset until it lands.
    let [x, y] = [0, 0];
    for (let pass = 0; pass < 3; pass += 1) {
      const box = element.getBoundingClientRect();
      const { left, top } = target();
      x += left - box.left;
      y += top - box.top;
      if (inline) {
        element.style.setProperty("left", `${x}px`, "important");
        element.style.setProperty("top", `${y}px`, "important");
      } else {
        element.style.setProperty("translate", `${x}px ${y}px`, "important");
      }
      await frame();
    }
    const { left, top } = target();
    const moved = element.getBoundingClientRect();
    return element.isConnected && Math.abs(moved.left - left) < 2 && Math.abs(moved.top - top) < 2;
  }, anchor);

/**
 * What is wrong with an open popup: text that wraps though the popup could grow to hold it, text
 * printed over other text, text cut off by the popup or a box inside it, or a popup that leaves the
 * viewport.
 */
export const popupIssues = (popup: ElementHandle) =>
  popup.evaluate((element) => {
    if (!(element instanceof HTMLElement)) return ["is not an HTML element"];
    interface Text {
      readonly label: string;
      readonly holder: Element;
      readonly lines: ReadonlyArray<DOMRect>;
    }
    const px = (value: number) => Math.round(value);
    const box = element.getBoundingClientRect();

    const outside = (): ReadonlyArray<string> => {
      const at = `${px(box.left)},${px(box.top)} ${px(box.width)}×${px(box.height)}`;
      const { clientWidth: width } = document.documentElement;
      if (box.left < -0.5 || box.top < -0.5 || box.right > width + 0.5) {
        return [`leaves the ${width}px wide viewport at ${at}`];
      }
      const height = window.innerHeight;
      return box.bottom > height + 0.5 ? [`leaves the ${height}px tall viewport at ${at}`] : [];
    };

    const unseen = (node: Element) => {
      for (let at: Element | null = node; at !== null && at !== element; at = at.parentElement) {
        const style = getComputedStyle(at);
        const clipped = (style.clip !== "auto" && style.clip !== "") || style.clipPath !== "none";
        if (clipped || style.visibility === "hidden" || style.display === "none") return true;
      }
      return false;
    };

    const textsOf = (): ReadonlyArray<Text> => {
      const texts: Array<Text> = [];
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
        const label = node.textContent?.trim() ?? "";
        const holder = node.parentElement;
        if (label === "" || holder === null || unseen(holder)) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        const lines = [...range.getClientRects()].filter((r) => r.width > 0.5 && r.height > 0.5);
        if (lines.length > 0) texts.push({ label: label.slice(0, 40), holder, lines });
      }
      return texts;
    };

    // A popup with a fixed width wraps where its design says. Measure how wide the rest grow.
    const wrapping = (texts: ReadonlyArray<Text>): ReadonlyArray<string> => {
      if (/(?:^|\s)w-(?:\d|\[|\()/u.test(element.className)) return [];
      const wrapped = texts.filter(
        ({ lines }) => new Set(lines.map((line) => Math.round(line.top))).size > 1,
      );
      if (wrapped.length === 0) return [];
      const before = element.style.width;
      element.style.width = "max-content";
      const ideal = element.getBoundingClientRect().width;
      element.style.width = before;
      return box.width < ideal - 1
        ? wrapped.map(
            ({ label }) =>
              `wraps "${label}" at ${px(box.width)}px though ${px(ideal)}px would hold it`,
          )
        : [];
    };

    const meets = (a: DOMRect, b: DOMRect) =>
      Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 &&
      Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1;
    const overlapping = (texts: ReadonlyArray<Text>) =>
      texts.flatMap(({ label, lines }, index) =>
        texts
          .slice(index + 1)
          .filter((other) => lines.some((a) => other.lines.some((b) => meets(a, b))))
          .map((other) => `prints "${label}" over "${other.label}"`),
      );

    // Text out of view in a scrolling box is reachable, and an ellipsis or a clamp is cut on purpose.
    const clipOf = (node: Element) => {
      const clip = { left: box.left, right: box.right, top: box.top, bottom: box.bottom };
      const free = { x: false, y: false };
      for (let at: Element | null = node; at !== null; at = at.parentElement) {
        const style = getComputedStyle(at);
        if (style.textOverflow === "ellipsis" || style.webkitLineClamp !== "none") return null;
        const rect = at.getBoundingClientRect();
        free.x ||= /auto|scroll/u.test(style.overflowX);
        free.y ||= /auto|scroll/u.test(style.overflowY);
        if (style.overflowX !== "visible") {
          clip.left = Math.max(clip.left, rect.left);
          clip.right = Math.min(clip.right, rect.right);
        }
        if (style.overflowY !== "visible") {
          clip.top = Math.max(clip.top, rect.top);
          clip.bottom = Math.min(clip.bottom, rect.bottom);
        }
        if (at === element) break;
      }
      return {
        ...clip,
        ...(free.x ? { left: -Infinity, right: Infinity } : {}),
        ...(free.y ? { top: -Infinity, bottom: Infinity } : {}),
      };
    };
    const cutOff = (texts: ReadonlyArray<Text>) =>
      texts.flatMap(({ label, holder, lines }) => {
        const clip = clipOf(holder);
        const cut = (line: DOMRect) =>
          clip !== null &&
          (line.left < clip.left - 1 ||
            line.right > clip.right + 1 ||
            line.top < clip.top - 1 ||
            line.bottom > clip.bottom + 1);
        return lines.some(cut) ? [`cuts off "${label}"`] : [];
      });

    const texts = textsOf();
    return [...outside(), ...wrapping(texts), ...overlapping(texts), ...cutOff(texts)];
  });
