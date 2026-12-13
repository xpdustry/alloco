/** Long enough for `collapsible-panel` to finish opening. */
const WATCH_MS = 320;

const scrollerOf = (element: HTMLElement) =>
  element.closest<HTMLElement>("[data-slot=scroll-area-viewport]");

/**
 * Scrolls along while `element` opens, so what it reveals is on screen: until its bottom edge fits,
 * or its top reaches the top. Any touch or wheel hands the scrolling back.
 */
export const followGrowth = (element: HTMLElement) => {
  const scroller = scrollerOf(element);
  if (scroller === null) return;
  const heard = new AbortController();
  const stop = () => heard.abort();
  for (const type of ["pointerdown", "wheel", "keydown"])
    globalThis.addEventListener(type, stop, { signal: heard.signal, capture: true, passive: true });
  let began: number | undefined;
  const step = (time: number) => {
    if (heard.signal.aborted) return;
    began ??= time;
    const row = element.getBoundingClientRect();
    const view = scroller.getBoundingClientRect();
    const hidden = Math.min(row.bottom - view.bottom, row.top - view.top);
    if (hidden > 0) scroller.scrollTop += hidden;
    if (time - began < WATCH_MS) requestAnimationFrame(step);
    else stop();
  };
  requestAnimationFrame(step);
};
