import { useState, useSyncExternalStore } from "react";

/** An element's laid out width in pixels, 0 until it is on the page. */
export const useWidth = () => {
  const [element, ref] = useState<HTMLElement | null>(null);
  const width = useSyncExternalStore(
    (notify) => {
      if (element === null) return () => {};
      const observer = new ResizeObserver(notify);
      observer.observe(element);
      return () => observer.disconnect();
    },
    () => element?.offsetWidth ?? 0,
  );
  return { ref, width };
};
