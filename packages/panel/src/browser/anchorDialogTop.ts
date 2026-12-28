import { watchSize } from "../ui/watchSize.ts";
import { FOLD_MS, isStill, PANEL_EASE } from "./panelMotion.ts";

/** Further than a fold carries it in a frame: what came in came in all at once. */
const LEAP_PX = 48;

/**
 * Keeps a centred dialog's top edge where it opened: it grows and shrinks at its foot, and rises
 * only once there is no room left below. One that opens on a spinner is centred again on what loads.
 */
export const holdTop = (dialog: HTMLElement | null) => {
  if (dialog === null) return;
  let opened = 0;
  let height = 0;
  let margin = 0;
  let loading = true;
  let from = 0;
  let rise: Animation | undefined;
  const risen = () => ({ marginTop: [`${from}px`, `${margin}px`] });
  const place = (smooth: boolean) => {
    const now = dialog.offsetHeight;
    const held = loading ? 0 : margin + (now - height) / 2;
    if (loading) opened = now;
    loading = dialog.querySelector("[data-slot=waiting]") !== null;
    const room = Math.max(0, Number.parseFloat(getComputedStyle(dialog).maxHeight) - now);
    height = now;
    margin = Math.max(-room, Math.min(now - opened, room)) / 2;
    dialog.style.marginTop = `${margin}px`;
    if (smooth && held - margin > LEAP_PX && !isStill()) {
      from = held;
      rise = dialog.animate(risen(), { duration: FOLD_MS, easing: PANEL_EASE });
    } else if (rise?.effect instanceof KeyframeEffect && rise.playState !== "finished") {
      // The fold is still growing: end where it leaves the dialog, not where it was on the way.
      rise.effect.setKeyframes(risen());
    }
  };
  const unwatch = watchSize([dialog], () => place(true));
  // Placed with the change itself, so nothing sees the dialog between its growing and its rising,
  // but after what unfolds inside went back to its height.
  const changes = new MutationObserver(() =>
    queueMicrotask(() => {
      if (dialog.offsetHeight !== height) place(true);
    }),
  );
  changes.observe(dialog, { childList: true, subtree: true });
  // A smaller window leaves less room, even to a dialog that keeps its size.
  const onResize = () => place(false);
  globalThis.addEventListener("resize", onResize);
  return () => {
    unwatch();
    changes.disconnect();
    globalThis.removeEventListener("resize", onResize);
  };
};
