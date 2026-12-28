import { watchSize } from "../ui/watchSize.ts";

/** Follows whether the stylesheet shows an element at the size its container has. */
export const watchDisplayed = (node: HTMLElement) => (emit: (displayed: boolean) => void) => {
  const { parentElement } = node;
  return watchSize(parentElement === null ? [node] : [node, parentElement], () =>
    emit(getComputedStyle(node).display !== "none"),
  );
};
