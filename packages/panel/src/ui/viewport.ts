import { useSyncExternalStore } from "react";

/** The layout viewport against what a soft keyboard leaves visible of it (`visualViewport`). */
export interface ViewportMetrics {
  readonly layoutHeight: number;
  readonly top: number;
  readonly height: number;
}

interface VisibleFrame {
  readonly top: number;
  readonly height: number;
  /** What the keyboard covers below the visible part. */
  readonly covered: number;
  /** `tight` where it leaves room for little more than the field, as on a phone on its side. */
  readonly keyboard: "open" | "tight" | null;
}

/** A smaller cover is the browser's own chrome, or the shortcut bar of a hardware keyboard. */
const KEYBOARD_PX = 100;
const TIGHT_PX = 240;

/** The part of the page left visible, or `null` when all of it is. */
export const visibleFrame = ({
  layoutHeight,
  top,
  height,
}: ViewportMetrics): VisibleFrame | null => {
  const hidden = Math.round(layoutHeight - height);
  if (hidden <= 1) return null;
  const offset = Math.min(hidden, Math.max(0, Math.round(top)));
  return {
    top: offset,
    height: Math.round(height),
    covered: hidden - offset,
    keyboard: hidden < KEYBOARD_PX ? null : height < TIGHT_PX ? "tight" : "open",
  };
};

const root = () => document.documentElement;

const keyboardOpen = () => root().dataset["keyboard"] !== undefined;

/**
 * Scrolls the focused field clear of what floats over its scroller (its `scroll-padding`). An editor
 * follows its own caret.
 */
export const revealFocus = () => {
  const field = document.activeElement;
  if (field instanceof HTMLElement && field !== document.body && !field.isContentEditable)
    field.scrollIntoView({ block: "nearest", inline: "nearest" });
};

/** Only a keyboard moves what was tapped: anything else on screen is already where it was pressed. */
const revealTyping = () => {
  if (keyboardOpen()) revealFocus();
};

const write = (frame: VisibleFrame | null) => {
  const { style, dataset } = root();
  if (frame === null) {
    for (const name of ["--vv-top", "--vv-height", "--kb"]) style.removeProperty(name);
  } else {
    style.setProperty("--vv-top", `${frame.top}px`);
    style.setProperty("--vv-height", `${frame.height}px`);
    style.setProperty("--kb", `${frame.covered}px`);
  }
  if (frame?.keyboard) dataset["keyboard"] = frame.keyboard;
  else delete dataset["keyboard"];
};

/**
 * Keeps the shell, sheets and dialogs in the part of the screen a soft keyboard leaves visible.
 * Phones slide the keyboard over the page and pan it to the focused field, which takes the header
 * away: `--vv-top` and `--vv-height` put the frame back over what shows, `--kb` is what is covered
 * below it, and `data-keyboard` marks the keyboard open. Pinching in to read keeps the frame as it
 * was. The listeners live with the document.
 */
export const watchViewport = () => {
  const view = globalThis.visualViewport;
  if (!view) return;
  let last = 0;
  const update = () => {
    const layoutHeight = root().clientHeight;
    const zoomed = Math.abs(view.scale - 1) > 0.01;
    // Unzoomed, the visible part would be as tall as ever: the keyboard is still there.
    if (zoomed && keyboardOpen() && layoutHeight - view.height * view.scale >= KEYBOARD_PX) return;
    const frame = zoomed
      ? null
      : visibleFrame({ layoutHeight, top: view.offsetTop, height: view.height });
    write(frame);
    // The panel scrolls inside its frame, never the document: undo what iOS scrolls to reach a field.
    if (globalThis.scrollY !== 0 && !zoomed) globalThis.scrollTo(0, 0);
    const height = frame?.keyboard ? frame.height : 0;
    if (height !== last) revealTyping();
    last = height;
  };
  update();
  view.addEventListener("resize", update);
  view.addEventListener("scroll", update);
  globalThis.addEventListener("scroll", update, { passive: true });
  document.addEventListener("focusin", () => requestAnimationFrame(revealTyping));
};

const subscribe = (onChange: () => void) => {
  const observer = new MutationObserver(onChange);
  observer.observe(root(), { attributes: true, attributeFilter: ["data-keyboard"] });
  return () => observer.disconnect();
};

export const useKeyboardOpen = () => useSyncExternalStore(subscribe, keyboardOpen);
