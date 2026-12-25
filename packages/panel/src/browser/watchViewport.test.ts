import { assert, describe, it, onTestFinished, vi } from "@effect/vitest";

import { onKeyboard, watchViewport } from "./watchViewport.ts";

type Listener = (event: object) => void;

const listeners = () => {
  const held = new Map<string, Array<Listener>>();
  return {
    addEventListener: (type: string, listener: Listener) => {
      held.set(type, [...(held.get(type) ?? []), listener]);
    },
    fire: (type: string, event: object = {}) => {
      for (const listener of held.get(type) ?? []) listener(event);
    },
  };
};

class FakeNode {
  contains(other: unknown) {
    return other === this;
  }
}

class FakeElement extends FakeNode {
  isContentEditable = false;
  ariaReadOnly: string | null = null;
  reveals = 0;
  scrollIntoView() {
    this.reveals += 1;
  }
}

class FakeInput extends FakeElement {
  readOnly = false;
  type = "text";
}

class FakeTextArea extends FakeElement {
  readOnly = false;
}

class FakeKeyboard extends EventTarget {
  overlaysContent = false;
  boundingRect = { height: 0 };
  show(height: number) {
    this.boundingRect = { height };
    this.dispatchEvent(new Event("geometrychange"));
  }
}

const KEYBOARD_MEMORY = "alloco_keyboard_tall";

const openPage = (
  options: {
    readonly height?: number;
    readonly keyboard?: FakeKeyboard;
    readonly last?: number;
  } = {},
) => {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  const height = options.height ?? 844;
  const styles = new Map<string, string>();
  const dataset: Record<string, string> = {};
  const root = {
    clientHeight: height,
    dataset,
    style: {
      setProperty: (name: string, value: string) => styles.set(name, value),
      removeProperty: (name: string) => styles.delete(name),
    },
  };
  const page: ReturnType<typeof listeners> & {
    readonly documentElement: typeof root;
    readonly body: FakeElement;
    activeElement: FakeElement | null;
  } = {
    ...listeners(),
    documentElement: root,
    body: new FakeElement(),
    activeElement: null,
  };
  const view = { ...listeners(), offsetTop: 0, height, scale: 1 };
  const storage = new Map<string, string>();
  if (options.last !== undefined) storage.set(KEYBOARD_MEMORY, String(options.last));
  const observers: Array<() => void> = [];
  const scrolls: Array<readonly [number, number]> = [];
  const globals = {
    document: page,
    visualViewport: view,
    navigator: options.keyboard === undefined ? {} : { virtualKeyboard: options.keyboard },
    matchMedia: () => ({ matches: true }),
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    },
    innerWidth: 390,
    innerHeight: height,
    scrollY: 0,
    scrollTo: (x: number, y: number) => scrolls.push([x, y]),
    addEventListener: () => {},
    requestAnimationFrame: (run: () => void) => run(),
    Node: FakeNode,
    HTMLElement: FakeElement,
    HTMLInputElement: FakeInput,
    HTMLTextAreaElement: FakeTextArea,
    MutationObserver: class {
      constructor(callback: () => void) {
        observers.push(callback);
      }
      observe() {}
      disconnect() {
        observers.length = 0;
      }
    },
  };
  for (const [name, value] of Object.entries(globals)) vi.stubGlobal(name, value);
  watchViewport();
  return {
    page,
    view,
    storage,
    scrolls,
    notify: () => {
      for (const observer of observers) observer();
    },
    resize: (next: Partial<Pick<typeof view, "height" | "offsetTop" | "scale">>) => {
      Object.assign(view, next);
      view.fire("resize");
    },
    tap: (field: FakeElement, moved = 0) => {
      const touch = { pointerType: "touch", target: field, clientX: 0, timeStamp: 100 };
      page.fire("pointerdown", { ...touch, clientY: 0 });
      page.fire("pointerup", { ...touch, clientY: moved });
      page.activeElement = field;
      page.fire("focusin", { target: field, timeStamp: 110 });
    },
    frame: () => ({
      top: styles.get("--vv-top"),
      height: styles.get("--vv-height"),
      covered: styles.get("--kb"),
      keyboard: dataset["keyboard"],
    }),
  };
};

const WHOLE = { top: undefined, height: undefined, covered: undefined, keyboard: undefined };

describe("the frame a soft keyboard leaves visible", () => {
  it("sits above the keyboard, wherever the browser panned the page", () => {
    const { resize, frame } = openPage();
    resize({ height: 544 });
    assert.deepStrictEqual(frame(), {
      top: "0px",
      height: "544px",
      covered: "300px",
      keyboard: "open",
    });
    resize({ offsetTop: 300 });
    assert.deepStrictEqual(frame(), {
      top: "300px",
      height: "544px",
      covered: "0px",
      keyboard: "open",
    });
  });

  it("follows a hardware keyboard's shortcut bar without calling it a keyboard", () => {
    const { resize, frame } = openPage();
    resize({ height: 789 });
    assert.deepStrictEqual(frame(), {
      top: "0px",
      height: "789px",
      covered: "55px",
      keyboard: undefined,
    });
  });

  it("leaves the whole page alone at rest, through subpixel jitter and after the keyboard", () => {
    const { resize, frame } = openPage();
    assert.deepStrictEqual(frame(), WHOLE);
    resize({ height: 843.2 });
    assert.deepStrictEqual(frame(), WHOLE);
    resize({ height: 544 });
    // iOS can leave the page panned after the keyboard closes.
    resize({ height: 844, offsetTop: 24 });
    assert.deepStrictEqual(frame(), WHOLE);
  });

  it("says when a phone on its side has room for little more than the field", () => {
    const { resize, frame } = openPage({ height: 304 });
    resize({ offsetTop: 24, height: 67 });
    assert.deepStrictEqual(frame(), {
      top: "24px",
      height: "67px",
      covered: "213px",
      keyboard: "tight",
    });
  });

  it("keeps the frame through a pinch over the keyboard, and does not take a pinch for one", () => {
    const { resize, frame } = openPage();
    resize({ height: 422, scale: 2 });
    assert.deepStrictEqual(frame(), WHOLE);
    resize({ height: 544, scale: 1 });
    const typing = frame();
    resize({ height: 272, scale: 2 });
    assert.deepStrictEqual(frame(), typing);
  });

  it("undoes the scroll iOS makes to reach a field, and reveals the field itself", () => {
    const { page, scrolls, resize } = openPage();
    const field = new FakeInput();
    page.activeElement = field;
    vi.stubGlobal("scrollY", 120);
    resize({ height: 544 });
    assert.deepStrictEqual(scrolls, [[0, 0]]);
    assert.strictEqual(field.reveals, 1);
  });
});

describe("a keyboard that reports its own place", () => {
  it("covers the page by the keyboard's height and remembers it", () => {
    const keyboard = new FakeKeyboard();
    const { frame, storage } = openPage({ keyboard });
    assert.isTrue(keyboard.overlaysContent);
    keyboard.show(320);
    assert.deepStrictEqual(frame(), {
      top: "0px",
      height: "524px",
      covered: "320px",
      keyboard: "open",
    });
    assert.strictEqual(storage.get(KEYBOARD_MEMORY), "320");
    keyboard.show(0);
    assert.deepStrictEqual(frame(), WHOLE);
    assert.strictEqual(storage.get(KEYBOARD_MEMORY), "320");
  });

  it("makes room at a tap for a keyboard as tall as the last, then takes the real height", () => {
    const keyboard = new FakeKeyboard();
    const { frame, tap } = openPage({ keyboard, last: 300 });
    tap(new FakeInput());
    assert.strictEqual(frame().covered, "300px");
    keyboard.show(340);
    assert.strictEqual(frame().covered, "340px");
    vi.advanceTimersByTime(5_000);
    assert.strictEqual(frame().covered, "340px");
  });

  it("gives the room back when no keyboard comes", () => {
    const { frame, tap } = openPage({ keyboard: new FakeKeyboard(), last: 300 });
    tap(new FakeInput());
    vi.advanceTimersByTime(1_499);
    assert.strictEqual(frame().covered, "300px");
    vi.advanceTimersByTime(1);
    assert.deepStrictEqual(frame(), WHOLE);
  });

  it("gives the room back at once when focus leaves for something that is not a field", () => {
    const { page, frame, tap } = openPage({ keyboard: new FakeKeyboard(), last: 300 });
    tap(new FakeInput());
    page.fire("focusout", { relatedTarget: new FakeInput() });
    assert.strictEqual(frame().covered, "300px");
    page.fire("focusout", { relatedTarget: null });
    assert.deepStrictEqual(frame(), WHOLE);
  });

  it("does not expect a keyboard for a drag, a checkbox, a read-only field or script focus", () => {
    const { page, frame, tap } = openPage({ keyboard: new FakeKeyboard(), last: 300 });
    page.fire("focusin", { target: new FakeInput(), timeStamp: 110 });
    assert.deepStrictEqual(frame(), WHOLE);
    tap(new FakeInput(), 40);
    assert.deepStrictEqual(frame(), WHOLE);
    tap(Object.assign(new FakeInput(), { type: "checkbox" }));
    assert.deepStrictEqual(frame(), WHOLE);
    tap(Object.assign(new FakeTextArea(), { readOnly: true }));
    assert.deepStrictEqual(frame(), WHOLE);
  });

  it("brings the keyboard back for a tap on the field that kept focus", () => {
    const keyboard = new FakeKeyboard();
    const { page, frame, tap } = openPage({ keyboard, last: 300 });
    const field = new FakeInput();
    tap(field);
    keyboard.show(300);
    // Android's Back closes the keyboard and keeps the focus.
    keyboard.show(0);
    assert.deepStrictEqual(frame(), WHOLE);
    page.fire("pointerup", { pointerType: "touch", target: field, timeStamp: 9_000 });
    assert.strictEqual(frame().covered, "300px");
  });

  it("does not expect a remembered keyboard that would not fit", () => {
    const { frame, tap } = openPage({ height: 400, keyboard: new FakeKeyboard(), last: 300 });
    tap(new FakeInput());
    assert.deepStrictEqual(frame(), WHOLE);
  });

  it("reveals the field again once the frame has followed the keyboard", () => {
    const keyboard = new FakeKeyboard();
    const { page } = openPage({ keyboard });
    const field = new FakeInput();
    page.activeElement = field;
    keyboard.show(300);
    assert.strictEqual(field.reveals, 1);
    vi.advanceTimersByTime(270);
    assert.strictEqual(field.reveals, 2);
  });
});

describe("onKeyboard", () => {
  it("says whether the keyboard is open now and at each change, until it is let go", () => {
    const { resize, notify } = openPage();
    const seen: Array<boolean> = [];
    const stop = onKeyboard((open) => seen.push(open));
    resize({ height: 544 });
    notify();
    resize({ height: 844 });
    notify();
    assert.deepStrictEqual(seen, [false, true, false]);
    stop();
    notify();
    assert.strictEqual(seen.length, 3);
  });
});
