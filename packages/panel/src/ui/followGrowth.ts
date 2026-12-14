/** Long enough for `collapsible-panel` to finish opening. */
const OPENING_MS = 320;
/** Gives up on a row that keeps moving for another reason. */
const LONGEST_MS = 1_000;
/** How quickly the scroll closes in on what is still hidden: about two thirds of it each time. */
const CLOSING_MS = 70;

/**
 * Scrolls along while `element` opens, so what it reveals is on screen: until its bottom edge fits,
 * or its top reaches the top. It eases towards that rather than keeping pace, as a long panel grows
 * faster than the eye follows. Any touch, wheel or key hands the scrolling back.
 */
export const followGrowth = (element: HTMLElement) => {
  const scroller = element.closest<HTMLElement>("[data-slot=scroll-area-viewport]");
  if (scroller === null) return;
  // The floating dock overlays the scrollport. Respect the same inset as keyboard focus.
  const inset = Number.parseFloat(getComputedStyle(scroller).scrollPaddingBottom) || 0;
  const heard = new AbortController();
  const stop = () => heard.abort();
  for (const type of ["pointerdown", "wheel", "keydown"])
    globalThis.addEventListener(type, stop, { signal: heard.signal, capture: true, passive: true });
  const still = globalThis.matchMedia("(prefers-reduced-motion: reduce)").matches;
  let began: number | undefined;
  let last = 0;
  // Scroll positions are rounded to device pixels: keep the exact one, or small steps get lost.
  let top = scroller.scrollTop;
  const step = (time: number) => {
    if (heard.signal.aborted) return;
    if (began === undefined) {
      began = time;
      last = time - 16;
    }
    const row = element.getBoundingClientRect();
    const view = scroller.getBoundingClientRect();
    const hidden = Math.min(row.bottom - view.bottom + inset, row.top - view.top);
    if (hidden > 0) {
      if (Math.abs(top - scroller.scrollTop) > 1) top = scroller.scrollTop;
      top += still ? hidden : hidden * (1 - Math.exp((last - time) / CLOSING_MS));
      scroller.scrollTop = top;
    }
    last = time;
    const open = time - began;
    if (open < OPENING_MS || (hidden > 1 && open < LONGEST_MS)) requestAnimationFrame(step);
    else {
      if (hidden > 0 && hidden <= 1) scroller.scrollTop = Math.ceil(scroller.scrollTop + hidden);
      stop();
    }
  };
  requestAnimationFrame(step);
};
