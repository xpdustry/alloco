import { flushSync } from "react-dom";

import { PANEL_EASE, PANEL_MS, POP_MS } from "./motion.ts";

/**
 * Takes `block` out of the page without a jump: it fades, `remove` takes it out, and what followed
 * it slides up into its place. Transform and opacity only, once; with reduced motion it goes at once.
 * `remove` runs in any case; one whose block left the page meanwhile (another screen) moves nothing.
 */
export const leaveInPlace = async (block: HTMLElement | null, remove: () => void) => {
  const still = globalThis.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (block === null || still || typeof block.animate !== "function") return remove();
  block.inert = true;
  const fade = block.animate([{ opacity: 1 }, { opacity: 0, transform: "scale(0.985)" }], {
    duration: POP_MS,
    easing: "ease-in",
    fill: "forwards",
  });
  await fade.finished.catch(() => undefined);
  if (!block.isConnected) return remove();
  // Where they stand now, the fade over: whatever moved meanwhile is where they start from.
  const after = [...(block.parentElement?.children ?? [])].filter(
    (each) => block.compareDocumentPosition(each) & Node.DOCUMENT_POSITION_FOLLOWING,
  );
  const tops = after.map((each) => each.getBoundingClientRect().top);
  flushSync(remove);
  // Still there if it was not taken after all: it comes back as it was.
  fade.cancel();
  block.inert = false;
  after.forEach((each, index) => {
    const by = (tops[index] ?? 0) - each.getBoundingClientRect().top;
    if (!each.isConnected || Math.abs(by) < 1) return;
    each.animate([{ transform: `translateY(${by}px)` }, { transform: "none" }], {
      duration: PANEL_MS,
      easing: PANEL_EASE,
    });
  });
};
