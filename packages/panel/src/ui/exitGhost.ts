import { useId, useLayoutEffect } from "react";

/** Field values, which the clone does not copy. A password shows as many bullets, never itself. */
const carryValues = (from: Element, to: Element) => {
  const fields = "input, textarea";
  const copies = to.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(fields);
  from.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(fields).forEach((field, index) => {
    const copy = copies[index];
    if (copy === undefined || (field instanceof HTMLInputElement && field.type === "file")) return;
    copy.value =
      field instanceof HTMLInputElement && field.type === "password"
        ? "•".repeat(field.value.length)
        : field.value;
    if (field instanceof HTMLInputElement && copy instanceof HTMLInputElement)
      copy.checked = field.checked;
  });
};

/**
 * Where each scrolled box stood, read in one pass, to put the copy's boxes there once it is in the
 * page. The copy is searched only when something was scrolled.
 */
const scrollsOf = (from: Element, to: Element) => {
  const boxes = [from, ...from.querySelectorAll("*")];
  const scrolled = boxes.flatMap((box, index) =>
    box.scrollTop !== 0 || box.scrollLeft !== 0
      ? [{ index, top: box.scrollTop, left: box.scrollLeft }]
      : [],
  );
  if (scrolled.length === 0) return [];
  const copies = [to, ...to.querySelectorAll("*")];
  return scrolled.flatMap(({ index, top, left }) => {
    const copy = copies[index];
    return copy === undefined ? [] : [{ copy, top, left }];
  });
};

/** Copies in the page, by the hook that left them: a remount takes its own back. */
const left = new Map<string, Array<HTMLElement>>();

/** Leaves a still copy of `node` in its place and plays the exit its own CSS describes. */
const leave = (key: string, node: HTMLElement) => {
  const ghost = node.cloneNode(true);
  if (!(ghost instanceof HTMLElement)) return;
  for (const each of [ghost, ...ghost.querySelectorAll("[id]")]) each.removeAttribute("id");
  ghost.removeAttribute("data-exit");
  ghost.setAttribute("aria-hidden", "true");
  ghost.inert = true;
  ghost.style.pointerEvents = "none";
  // As it stood: no entrance (`@starting-style`, `animate-in`) plays again, and the exit holds its
  // last frame until the copy goes.
  ghost.style.transition = "none";
  ghost.style.animation = "none";
  carryValues(node, ghost);
  const scrolls = scrollsOf(node, ghost);
  let fallback: ReturnType<typeof setTimeout> | undefined;
  const gone = () => {
    clearTimeout(fallback);
    ghost.remove();
    const rest = left.get(key)?.filter((each) => each !== ghost) ?? [];
    if (rest.length === 0) left.delete(key);
    else left.set(key, rest);
  };
  fallback = setTimeout(gone, 1000);
  left.set(key, [...(left.get(key) ?? []), ghost]);
  document.body.append(ghost);
  try {
    for (const { copy, top, left: across } of scrolls) {
      copy.scrollTop = top;
      copy.scrollLeft = across;
    }
    // Its style as it stands now, before the exit starts from there.
    getComputedStyle(ghost).getPropertyValue("opacity");
    ghost.style.transition = "";
    ghost.style.animation = "";
    ghost.style.animationFillMode = "forwards";
    ghost.removeAttribute("data-open");
    ghost.setAttribute("data-closed", "");
    ghost.setAttribute("data-ending-style", "");
    // Its own animations only: a spinner inside it never finishes.
    const exits = ghost.getAnimations().map((animation) => animation.finished);
    void Promise.allSettled(exits).then(gone);
  } catch {
    gone();
  }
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
  useLayoutEffect(() => {
    // StrictMode unmounts and mounts again at once: what that unmount left is not an exit.
    for (const ghost of left.get(key) ?? []) ghost.remove();
    left.delete(key);
    return () => {
      if (typeof Element.prototype.animate !== "function") return;
      if (document.documentElement.dataset["shell"] === "phone") return;
      if (globalThis.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
      for (const node of document.querySelectorAll<HTMLElement>(
        `[data-exit="${CSS.escape(key)}"]`,
      )) {
        if (node.hasAttribute("data-open")) leave(key, node);
      }
    };
  }, [key]);
  return { "data-exit": key };
};
