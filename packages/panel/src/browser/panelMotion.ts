/** The same curve and durations as `--ease-panel` and `--duration-*` in styles/panel.css. */
export const PANEL_EASE = "cubic-bezier(0.22, 1, 0.36, 1)";
export const FOLD_MS = 300;
export const ROW_MS = 150;

export const isStill = () => globalThis.matchMedia("(prefers-reduced-motion: reduce)").matches;
