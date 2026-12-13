import { useLayoutEffect, useRef, useState, type RefObject } from "react";

export interface ViewportMetrics {
  readonly containerBottom: number;
  readonly containerHeight: number;
  readonly visualTop: number;
  readonly visualHeight: number;
  readonly visualScale: number;
}

/** Minimum height kept for the console toolbar, output strip and composer when a soft keyboard opens. */
const MIN_VISIBLE_CONSOLE_PX = 160;

/** Minimum viewport shrink treated as an open soft keyboard (distinguishes browser chrome shifts). */
const KEYBOARD_OPEN_PX = 100;

/** Remaining shrink below which a previously seen soft keyboard counts as dismissed. */
const KEYBOARD_CLOSED_PX = 40;

/** Computes how many pixels of the console container are occluded at the bottom by the soft keyboard. */
export const computeKeyboardInset = (metrics: ViewportMetrics): number => {
  if (Math.abs(metrics.visualScale - 1) > 0.01) return 0;
  const visibleBottom = metrics.visualTop + metrics.visualHeight;
  const raw = Math.round(metrics.containerBottom - visibleBottom);
  const overlap = raw <= 1 ? 0 : raw;
  const maxLift =
    metrics.containerHeight > 0
      ? Math.max(0, Math.round(metrics.containerHeight - MIN_VISIBLE_CONSOLE_PX))
      : overlap;
  return Math.min(maxLift, overlap);
};

interface KeyboardState {
  readonly inset: number;
  readonly dismissed: boolean;
}

const REST: KeyboardState = { inset: 0, dismissed: false };

const currentVisualHeight = (vv: VisualViewport | null) => vv?.height ?? window.innerHeight;

const currentVisualWidth = (vv: VisualViewport | null) => vv?.width ?? window.innerWidth;

/**
 * Tracks mobile soft-keyboard occlusion via `visualViewport` resize and scroll events so the
 * composer lifts above the keyboard without shifting the top header/tabs or double-lifting when
 * the browser already resizes the layout viewport.
 */
export const useMobileKeyboard = (
  enabled: boolean,
  containerRef: RefObject<HTMLDivElement | null>,
  composerFocused: boolean,
) => {
  const [state, setState] = useState<KeyboardState>(REST);
  const restHeightRef = useRef(0);
  const lastWidthRef = useRef(0);
  const sawKeyboardRef = useRef(false);

  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- subscribes to visualViewport resize and scroll to lift the mobile console above the soft keyboard before paint.
  useLayoutEffect(() => {
    if (!enabled) {
      sawKeyboardRef.current = false;
      restHeightRef.current = 0;
      return;
    }

    const vv = window.visualViewport ?? null;
    const width = currentVisualWidth(vv);
    const height = currentVisualHeight(vv);
    if (lastWidthRef.current !== width || restHeightRef.current === 0) {
      lastWidthRef.current = width;
      restHeightRef.current = height;
    }

    const measure = () => {
      const el = containerRef.current;
      if (el === null) return;
      const viewport = window.visualViewport ?? null;
      const vw = currentVisualWidth(viewport);
      const vh = currentVisualHeight(viewport);

      if (Math.abs(vw - lastWidthRef.current) > 1) {
        lastWidthRef.current = vw;
        restHeightRef.current = vh;
        sawKeyboardRef.current = false;
      }

      if (!composerFocused) {
        restHeightRef.current = Math.max(restHeightRef.current, vh);
        sawKeyboardRef.current = false;
      }

      const scale = viewport?.scale ?? 1;
      const visualTop = viewport?.offsetTop ?? 0;

      // Prevent iOS Safari from scrolling the fixed shell off-screen when focusing the bottom input.
      if (
        composerFocused &&
        Math.abs(scale - 1) <= 0.01 &&
        (window.scrollY !== 0 || (visualTop > 0 && window.innerHeight - vh >= KEYBOARD_OPEN_PX))
      ) {
        window.scrollTo(0, 0);
      }

      const rect = el.getBoundingClientRect();
      const inset =
        viewport === null
          ? 0
          : computeKeyboardInset({
              containerBottom: rect.bottom,
              containerHeight: el.clientHeight,
              visualTop: viewport.offsetTop,
              visualHeight: viewport.height,
              visualScale: viewport.scale,
            });

      const shrink = Math.max(0, Math.round(restHeightRef.current - vh));
      let dismissed = false;
      if (composerFocused) {
        if (inset >= KEYBOARD_OPEN_PX || shrink >= KEYBOARD_OPEN_PX) {
          sawKeyboardRef.current = true;
        } else if (
          sawKeyboardRef.current &&
          inset < KEYBOARD_CLOSED_PX &&
          shrink < KEYBOARD_CLOSED_PX
        ) {
          dismissed = true;
        }
      }

      setState((prev) =>
        prev.inset === inset && prev.dismissed === dismissed ? prev : { inset, dismissed },
      );
    };

    measure();
    vv?.addEventListener("resize", measure);
    vv?.addEventListener("scroll", measure);
    window.addEventListener("resize", measure);
    window.addEventListener("scroll", measure, { passive: true });
    return () => {
      vv?.removeEventListener("resize", measure);
      vv?.removeEventListener("scroll", measure);
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", measure);
    };
  }, [enabled, containerRef, composerFocused]);

  const clearDismissed = () => {
    sawKeyboardRef.current = false;
    setState((prev) => (prev.dismissed ? { ...prev, dismissed: false } : prev));
  };

  return {
    inset: enabled ? state.inset : 0,
    dismissed: enabled && composerFocused ? state.dismissed : false,
    clearDismissed,
  };
};
