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
/** How far a finger may wander and still have tapped. */
const TAP_SLOP_PX = 10;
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

/** Chromium's VirtualKeyboard API: the keyboard's place over the page, once Android has told it. */
interface VirtualKeyboard extends EventTarget {
  overlaysContent: boolean;
  readonly boundingRect: DOMRectReadOnly;
}

/**
 * Lets Chromium lay the keyboard over the page and say where it stands, so the frame can rise with it
 * (`data-keyboard-follows`, index.css) instead of the browser panning or resizing the page once the
 * keyboard is up. Elsewhere, as on iOS and Firefox, the visual viewport reports it then.
 */
const isVirtualKeyboard = (value: unknown): value is VirtualKeyboard =>
  value instanceof EventTarget && "boundingRect" in value && "overlaysContent" in value;

const followKeyboard = (): VirtualKeyboard | null => {
  const keyboard = "virtualKeyboard" in navigator ? navigator.virtualKeyboard : undefined;
  if (!isVirtualKeyboard(keyboard) || !globalThis.matchMedia("(pointer: coarse)").matches)
    return null;
  keyboard.overlaysContent = true;
  root().dataset["keyboardFollows"] = "";
  return keyboard;
};

/** How long the frame takes to follow the keyboard: `--duration-panel`. */
const FOLLOW_MS = 250;
/** How long a tapped field waits for its keyboard before the frame stops making room for one. */
const AWAIT_MS = 1500;
/** How soon after a touch a focus is that touch's: a keyboard is on its way. */
const TAP_MS = 1000;

const editable = (target: EventTarget | null): target is HTMLElement => {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable || target instanceof HTMLTextAreaElement) return !isReadOnly(target);
  return (
    target instanceof HTMLInputElement &&
    !target.readOnly &&
    !/^(?:button|checkbox|color|file|hidden|image|radio|range|reset|submit)$/u.test(target.type)
  );
};
const isReadOnly = (field: HTMLElement) =>
  field instanceof HTMLTextAreaElement ? field.readOnly : field.ariaReadOnly === "true";

const framed = new Set<() => void>();

/**
 * Calls `listener` when the keyboard's frame changes height, and again once the frame has eased
 * there. Chromium's keyboard leaves the visual viewport alone, so its resize never says so.
 */
export const onKeyboardFrame = (listener: () => void) => {
  framed.add(listener);
  return () => {
    framed.delete(listener);
  };
};

const frameChanged = () => {
  revealTyping();
  for (const listener of framed) listener();
};

/** The last keyboard's height, by how the phone is held: the next one is likely as tall. */
const remembered = {
  key: () => `alloco_keyboard_${innerWidth > innerHeight ? "wide" : "tall"}`,
  read(): number | null {
    try {
      const height = Number(localStorage.getItem(this.key()));
      return height >= KEYBOARD_PX ? height : null;
    } catch {
      return null;
    }
  },
  write(height: number) {
    try {
      localStorage.setItem(this.key(), String(Math.round(height)));
    } catch {
      // Storage can be disabled: the frame then waits for the keyboard.
    }
  },
};

/**
 * Keeps the shell, sheets and dialogs in the part of the screen a soft keyboard leaves visible.
 * Phones slide the keyboard over the page and pan it to the focused field, which takes the header
 * away: `--vv-top` and `--vv-height` put the frame back over what shows, `--kb` is what is covered
 * below it, and `data-keyboard` marks the keyboard open. Pinching in to read keeps the frame as it
 * was. The listeners live with the document.
 *
 * Android only says how tall the keyboard is once it is up. Where the frame follows the keyboard, a
 * tapped field makes room for one as tall as the last at once, so the field rises with it rather than
 * hiding behind it until then; the keyboard's own height corrects that, or its absence undoes it.
 */
export const watchViewport = () => {
  const view = globalThis.visualViewport;
  if (!view) return;
  const keyboard = followKeyboard();
  let last = 0;
  let settled: ReturnType<typeof setTimeout> | undefined;
  /** The height a keyboard on its way is expected to have. */
  let expected: number | null = null;
  let awaiting: ReturnType<typeof setTimeout> | undefined;
  let touched = -Infinity;
  const update = () => {
    const layoutHeight = root().clientHeight;
    const zoomed = Math.abs(view.scale - 1) > 0.01;
    let frame: VisibleFrame | null;
    if (keyboard === null) {
      // Unzoomed, the visible part would be as tall as ever: the keyboard is still there.
      if (zoomed && keyboardOpen() && layoutHeight - view.height * view.scale >= KEYBOARD_PX)
        return;
      frame = zoomed
        ? null
        : visibleFrame({ layoutHeight, top: view.offsetTop, height: view.height });
    } else {
      // The keyboard stands over the layout viewport, which a pinch leaves where it was.
      // A keyboard remembered from a taller window (split screen, a turn) is not expected to fit.
      const predicted = expected !== null && expected <= layoutHeight * 0.6 ? expected : 0;
      const covered = keyboard.boundingRect.height || predicted;
      frame = visibleFrame({ layoutHeight, top: 0, height: layoutHeight - covered });
    }
    write(frame);
    // The panel scrolls inside its frame, never the document: undo what iOS scrolls to reach a field.
    if (globalThis.scrollY !== 0 && !zoomed) globalThis.scrollTo(0, 0);
    const height = frame?.keyboard ? frame.height : 0;
    if (height !== last) {
      frameChanged();
      // The frame is still on its way: reveal the field again where it ends.
      if (keyboard !== null) {
        clearTimeout(settled);
        settled = setTimeout(frameChanged, FOLLOW_MS + 20);
      }
    }
    last = height;
  };
  const settle = () => {
    clearTimeout(awaiting);
    expected = null;
    update();
  };
  update();
  if (keyboard !== null) {
    keyboard.addEventListener("geometrychange", () => {
      const { height } = keyboard.boundingRect;
      if (height >= KEYBOARD_PX) remembered.write(height);
      settle();
    });
    const expect = () => {
      if (keyboardOpen()) return;
      expected = remembered.read();
      if (expected === null) return;
      update();
      clearTimeout(awaiting);
      // A hardware keyboard, or a browser that kept its own, never sends one.
      awaiting = setTimeout(settle, AWAIT_MS);
    };
    let pressed: { readonly x: number; readonly y: number } | null = null;
    document.addEventListener(
      "pointerdown",
      (event) => {
        if (event.pointerType === "touch") pressed = { x: event.clientX, y: event.clientY };
      },
      { capture: true, passive: true },
    );
    document.addEventListener(
      "pointerup",
      (event) => {
        if (event.pointerType !== "touch") return;
        const from = pressed;
        pressed = null;
        // A finger that dragged (a sheet, a list) asked for no keyboard.
        if (
          from !== null &&
          Math.hypot(event.clientX - from.x, event.clientY - from.y) > TAP_SLOP_PX
        )
          return;
        touched = event.timeStamp;
        // Android's Back closes the keyboard and keeps the focus: tapping the field brings it back.
        const field = document.activeElement;
        if (editable(field) && event.target instanceof Node && field.contains(event.target))
          expect();
      },
      { capture: true, passive: true },
    );
    document.addEventListener("focusin", (event) => {
      if (editable(event.target) && event.timeStamp - touched <= TAP_MS) expect();
    });
    document.addEventListener("focusout", (event) => {
      if (expected !== null && !editable(event.relatedTarget)) settle();
    });
  }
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
