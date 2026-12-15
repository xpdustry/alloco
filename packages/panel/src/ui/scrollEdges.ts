/** Which edges of a scrolling element have more of its content beyond them, kept current as it scrolls and resizes. */
import { useState, type UIEvent } from "react";

interface Beyond {
  /** More lies before the visible part: to the left, or above. */
  readonly start: boolean;
  /** More lies after it: to the right, or below. */
  readonly end: boolean;
}

type Axis = "x" | "y";

/** 1 px tolerance for subpixel layout sizes falling short of the scroll size. */
const beyondOf = (box: HTMLElement, axis: Axis): Beyond =>
  axis === "x"
    ? {
        start: box.scrollLeft > 1,
        end: box.scrollLeft + box.clientWidth < box.scrollWidth - 1,
      }
    : {
        start: box.scrollTop > 1,
        end: box.scrollTop + box.clientHeight < box.scrollHeight - 1,
      };

const FADES = {
  none: "",
  above: "fade-above",
  below: "fade-below",
  both: "fade-both",
} as const;

/** The mask that fades a vertical list out towards the edges more of it lies beyond. */
const fadeOf = ({ start, end }: Beyond) =>
  FADES[start ? (end ? "both" : "above") : end ? "below" : "none"];

/** Observe changes to a scroll viewport and, when needed, the extent of its contents. */
export const observeScrollArea = (box: HTMLElement, changed: () => void, includeContent = true) => {
  const observer = new ResizeObserver(changed);
  observer.observe(box);
  if (includeContent && box.firstElementChild !== null) observer.observe(box.firstElementChild);
  return () => observer.disconnect();
};

/**
 * Give `watch` as the scrolling element's `ref` and `onScroll` as its scroll handler; `fade` is the
 * class that fades a vertical list out where more of it lies beyond.
 */
export const useScrollEdges = (axis: Axis) => {
  const [beyond, setBeyond] = useState<Beyond>({ start: false, end: false });
  const read = (box: HTMLElement) => {
    const next = beyondOf(box, axis);
    setBeyond((old) => (old.start === next.start && old.end === next.end ? old : next));
  };
  return {
    beyond,
    fade: fadeOf(beyond),
    watch: (box: HTMLElement | null) => {
      if (box === null) return;
      return observeScrollArea(box, () => read(box));
    },
    onScroll: (event: UIEvent<HTMLElement>) => read(event.currentTarget),
  };
};
