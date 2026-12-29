/** Calls `onSize` once the elements are measured, and again whenever one changes size. */
export const watchSize = (elements: ReadonlyArray<Element>, onSize: () => void) => {
  if (typeof ResizeObserver === "undefined") return () => {};
  const observer = new ResizeObserver(onSize);
  for (const element of elements) observer.observe(element);
  return () => observer.disconnect();
};
