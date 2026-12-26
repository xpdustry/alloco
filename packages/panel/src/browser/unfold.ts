import { watchSize } from "../ui/watchSize.ts";
import { FOLD_MS, isStill, PANEL_EASE, ROW_MS } from "./panelMotion.ts";
import { arrived } from "./reveal.ts";

/**
 * Keeps what arrives in a box calm. The steps an operation loads, one more fact or a refusal would
 * push everything below at once; here the box grows, or shrinks, from the height it had. A `fold`
 * watches all its content. `fields` and `rows` watch only their own children, which fade in.
 */
export const unfoldArrivals = (content: HTMLElement | null, as: "fold" | "fields" | "rows") => {
  const clip = content?.parentElement ?? null;
  if (content === null || clip === null) return;
  const panel = as === "fold" ? clip.parentElement : null;
  const opens = () => {
    if (panel?.hasAttribute("data-open") === true)
      arrived({ part: panel, box: panel, holds: true });
  };
  opens();
  // As a fold opens in styles/panel.css.
  const timing = { duration: as === "rows" ? ROW_MS : FOLD_MS, easing: PANEL_EASE };
  let height = content.offsetHeight;
  let growing: Animation | undefined;
  // Follows what changes size by itself, such as a fold inside this one.
  const unwatch = watchSize([content], () => {
    height = content.offsetHeight;
  });
  // Hears of new content before it is painted.
  const arrivals = new MutationObserver((changes) => {
    // Opened again while it closes.
    if (changes.some(({ target }) => target === panel)) opens();
    // What a fold or a glide inside this one receives, it moves itself.
    const own = changes.filter(({ target }) => {
      const at = target instanceof Element ? target : target.parentElement;
      return at?.closest("[data-slot=fold], [data-slot=glide]") === content;
    });
    if (own.length === 0) return;
    const from = /running|paused/u.test(growing?.playState ?? "") ? clip.offsetHeight : height;
    growing?.cancel();
    height = content.offsetHeight;
    const added = [...content.children].filter(
      (each) => panel === null && own.some(({ addedNodes }) => [...addedNodes].includes(each)),
    );
    const last = added.at(-1);
    if (last !== undefined) arrived({ part: last, box: clip, holds: as === "fields" });
    if (isStill() || (as === "rows" && added.length > 1)) return;
    for (const each of added) each.animate({ opacity: [0, 1] }, timing);
    if (Math.abs(height - from) < 2) return;
    growing = clip.animate(
      { height: [`${from}px`, `${height}px`], overflowY: ["clip", "clip"] },
      timing,
    );
  });
  const deep = panel !== null;
  arrivals.observe(content, { childList: true, characterData: deep, subtree: deep });
  if (panel !== null) arrivals.observe(panel, { attributeFilter: ["data-open"] });
  return () => {
    unwatch();
    arrivals.disconnect();
  };
};
