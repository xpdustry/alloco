interface ViewportMetrics {
  readonly layoutHeight: number;
  readonly top: number;
  readonly height: number;
}

interface VisibleFrame {
  readonly top: number;
  readonly height: number;
  readonly covered: number;
  readonly keyboard: "open" | "tight" | null;
}

/** The browser's own chrome and a hardware keyboard's shortcut bar also shrink the viewport, by less. */
const KEYBOARD_PX = 100;
const TAP_SLOP_PX = 10;
const TIGHT_PX = 240;

const visibleFrame = ({ layoutHeight, top, height }: ViewportMetrics): VisibleFrame | null => {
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

export const revealFocus = () => {
  const field = document.activeElement;
  if (field instanceof HTMLElement && field !== document.body && !field.isContentEditable)
    field.scrollIntoView({ block: "nearest", inline: "nearest" });
};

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

/** Chromium's VirtualKeyboard API reports the keyboard's place over the page. */
interface VirtualKeyboard extends EventTarget {
  overlaysContent: boolean;
  readonly boundingRect: DOMRectReadOnly;
}

/** Safari and Firefox do not have this API, and report the keyboard through `visualViewport` once it is up. */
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

const FOLLOW_MS = 250;
const AWAIT_MS = 1500;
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
      // Storage can be disabled.
    }
  },
};

/**
 * Phones slide the keyboard over the page and pan the page to the focused field, which takes the
 * header out of view. Android reports the keyboard's height only once it is up.
 */
export const watchViewport = () => {
  const view = globalThis.visualViewport;
  if (!view) return;
  const keyboard = followKeyboard();
  let last = 0;
  let settled: ReturnType<typeof setTimeout> | undefined;
  let expected: number | null = null;
  let awaiting: ReturnType<typeof setTimeout> | undefined;
  let touched = -Infinity;
  const update = () => {
    const layoutHeight = root().clientHeight;
    const zoomed = Math.abs(view.scale - 1) > 0.01;
    let frame: VisibleFrame | null;
    if (keyboard === null) {
      if (zoomed && keyboardOpen() && layoutHeight - view.height * view.scale >= KEYBOARD_PX)
        return;
      frame = zoomed
        ? null
        : visibleFrame({ layoutHeight, top: view.offsetTop, height: view.height });
    } else {
      // A pinch moves the visual viewport and leaves the layout viewport, which the keyboard covers, in place.
      const predicted = expected !== null && expected <= layoutHeight * 0.6 ? expected : 0;
      const covered = keyboard.boundingRect.height || predicted;
      frame = visibleFrame({ layoutHeight, top: 0, height: layoutHeight - covered });
    }
    write(frame);
    // iOS scrolls the document to reach a focused field.
    if (globalThis.scrollY !== 0 && !zoomed) globalThis.scrollTo(0, 0);
    const height = frame?.keyboard ? frame.height : 0;
    if (height !== last) {
      revealTyping();
      if (keyboard !== null) {
        clearTimeout(settled);
        settled = setTimeout(revealTyping, FOLLOW_MS + 20);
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
      // A hardware keyboard does not resize the viewport.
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
        if (
          from !== null &&
          Math.hypot(event.clientX - from.x, event.clientY - from.y) > TAP_SLOP_PX
        )
          return;
        touched = event.timeStamp;
        // Android's Back closes the keyboard and keeps the focus.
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

export const onKeyboard = (listener: (open: boolean) => void) => {
  const observer = new MutationObserver(() => listener(keyboardOpen()));
  observer.observe(root(), { attributes: true, attributeFilter: ["data-keyboard"] });
  listener(keyboardOpen());
  return () => observer.disconnect();
};
