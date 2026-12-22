import { useId, useLayoutEffect } from "react";

/** Copies what the clone cannot: scroll offsets and typed values. */
const carryOver = (from: Element, to: Element) => {
  const sources = [from, ...from.querySelectorAll("*")];
  const copies = [to, ...to.querySelectorAll("*")];
  sources.forEach((source, index) => {
    const copy = copies[index];
    if (copy === undefined) return;
    if (source.scrollTop !== 0 || source.scrollLeft !== 0) {
      copy.scrollTop = source.scrollTop;
      copy.scrollLeft = source.scrollLeft;
    }
    if (source instanceof HTMLInputElement && copy instanceof HTMLInputElement) {
      copy.value = source.value;
      copy.checked = source.checked;
    } else if (source instanceof HTMLTextAreaElement && copy instanceof HTMLTextAreaElement) {
      copy.value = source.value;
    }
  });
};

/** Leaves a still copy of `node` in its place and plays the exit its own CSS describes. */
const leave = (node: HTMLElement) => {
  const ghost = node.cloneNode(true);
  if (!(ghost instanceof HTMLElement)) return;
  for (const each of [ghost, ...ghost.querySelectorAll("[id]")]) each.removeAttribute("id");
  ghost.removeAttribute("data-exit");
  ghost.setAttribute("aria-hidden", "true");
  ghost.inert = true;
  ghost.style.pointerEvents = "none";
  // As it stood: no entrance (`@starting-style`, `animate-in`) plays again.
  ghost.style.transition = "none";
  ghost.style.animation = "none";
  document.body.append(ghost);
  carryOver(node, ghost);
  // Its style as it stands now, before the exit starts from there.
  getComputedStyle(ghost).getPropertyValue("opacity");
  ghost.style.transition = "";
  ghost.style.animation = "";
  ghost.removeAttribute("data-open");
  ghost.setAttribute("data-closed", "");
  ghost.setAttribute("data-ending-style", "");
  // Its own animations only: a spinner inside it never finishes.
  const exits = ghost.getAnimations().map((animation) => animation.finished);
  const gone = () => ghost.remove();
  void Promise.allSettled(exits).then(gone);
  setTimeout(gone, 1000);
};

/**
 * Most dialogs are mounted open and unmounted to close (`{x ? <Dialog open … /> : null}`), so
 * Base UI never sees them close and they vanish in a frame. Spread the returned props on the
 * backdrop and the popup: one unmounted while still open leaves a copy behind, inert and hidden
 * from assistive technology, that plays the exit its classes already describe (`data-closed`,
 * `data-ending-style`), then goes. With reduced motion there is no exit to play, and no copy.
 * Desktop only: a phone's sheets close through their own state.
 */
export const useExitGhost = () => {
  const key = useId();
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- copies the popup's DOM as React removes it, which only its unmount sees.
  useLayoutEffect(
    () => () => {
      if (typeof Element.prototype.animate !== "function") return;
      if (document.documentElement.dataset["shell"] === "phone") return;
      if (globalThis.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
      for (const node of document.querySelectorAll<HTMLElement>(
        `[data-exit="${CSS.escape(key)}"]`,
      )) {
        if (node.hasAttribute("data-open")) leave(node);
      }
    },
    [key],
  );
  return { "data-exit": key };
};
