import { watchSize } from "../ui/watchSize.ts";
import { FOLD_MS, PANEL_EASE } from "./panelMotion.ts";

/**
 * Keeps what arrives in an open fold calm. The steps an operation loads, one more fact or a refusal
 * would push everything below at once; here the fold grows, or shrinks, from the height it had.
 */
export const unfoldArrivals = (content: HTMLElement | null) => {
  const clip = content?.parentElement ?? null;
  if (content === null || clip === null) return;
  let height = content.offsetHeight;
  let growing: Animation | undefined;
  // Follows what changes size by itself, such as a fold inside this one.
  const unwatch = watchSize([content], () => {
    height = content.offsetHeight;
  });
  // Hears of new content before it is painted.
  const arrivals = new MutationObserver((changes) => {
    // What a fold inside this one receives, it unfolds itself.
    const own = changes.some(({ target }) => {
      const at = target instanceof Element ? target : target.parentElement;
      return at?.closest("[data-slot=fold]") === content;
    });
    if (!own) return;
    const from = growing?.playState === "running" ? clip.offsetHeight : height;
    height = content.offsetHeight;
    if (Math.abs(height - from) < 2) return;
    if (globalThis.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    // As a fold opens in styles/panel.css.
    growing = clip.animate(
      { height: [`${from}px`, `${height}px`] },
      { duration: FOLD_MS, easing: PANEL_EASE },
    );
  });
  arrivals.observe(content, { childList: true, characterData: true, subtree: true });
  return () => {
    unwatch();
    arrivals.disconnect();
  };
};
