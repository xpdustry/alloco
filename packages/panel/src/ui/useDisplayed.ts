import { useState, useSyncExternalStore } from "react";

/** Follow a control's responsive display rules without duplicating its breakpoints in JS. */
export const useDisplayed = () => {
  const [element, ref] = useState<HTMLElement | null>(null);
  const displayed = useSyncExternalStore(
    (notify) => {
      if (element === null) return () => {};
      const observer = new ResizeObserver(notify);
      observer.observe(element);
      return () => observer.disconnect();
    },
    () => element !== null && getComputedStyle(element).display !== "none",
  );
  return { ref, displayed };
};
