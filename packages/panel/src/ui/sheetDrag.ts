import {
  clampOffset,
  recordSample,
  releaseTravel,
  releaseVelocity,
  type Sample,
  settleDuration,
  shouldDismiss,
  shouldSuppressClick,
} from "./sheetPhysics.ts";

/* A phone sheet under the finger. It moves by its transform, at most once a frame, from its header
   anywhere and from its body once that is scrolled to the top, and leaves by how far and how fast it
   was thrown. Scrolling, sliders, editors and selections keep their own gestures, and so do fields
   under a mouse, which selects their text; a finger drags the sheet from a field as from anywhere.
   A press that travels never clicks. Ported from an existing in-house sheet implementation. */

const SETTLE_EASE = "cubic-bezier(0.32, 0.72, 0, 1)";
const DRAG_SLOP = 2;
/** How far a press may wander and still be a tap: a button's drag starts past it, and its click is dropped. */
const TAP_SLOP = 8;
/** What keeps its own drag: sliders, editors, and anything marked to. */
const OWN_GESTURE =
  'input[type="range"], [data-slot="slider-gesture"], [contenteditable="true"], [contenteditable=""], [role="slider"], [data-sheet-keep-drag]';
/** Where a mouse or pen selects text instead. */
const SELECTS_TEXT = "input, textarea, select";
/** What a tap acts on, so a wobble while tapping it is not yet a drag. */
const TAPPABLE = "button, a, input, textarea, select, label";

type Surface = "handle" | "body";
type Mode = "undecided" | "drag" | "ignore";
type Input =
  | { readonly kind: "touch"; readonly id: number; readonly target: EventTarget | null }
  | { readonly kind: "pointer"; readonly id: number; readonly type: string };

interface Gesture {
  readonly input: Input;
  readonly surface: Surface;
  readonly target: Element | null;
  readonly startX: number;
  readonly startY: number;
  readonly startOffset: number;
  readonly span: number;
  readonly slop: number;
  /** It caught the sheet on its way back open: it goes on there unless the drag takes it. */
  readonly caught: boolean;
  mode: Mode;
  currentY: number;
  offset: number;
  samples: Array<Sample>;
  /** It went past a tap's reach at some point, even if it came back. */
  travelled: boolean;
}

export interface SheetParts {
  /** What moves. */
  readonly sheet: HTMLElement;
  /** Drags the sheet either way from anywhere on it. */
  readonly handle: HTMLElement;
  /** Drags the sheet down once its scroller is at the top. */
  readonly body: HTMLElement;
  /** Darkens the page as the sheet covers it. */
  readonly backdrop: () => HTMLElement | null;
}

export interface SheetOptions {
  /** Whether a throw may close it now. */
  readonly dismissible: () => boolean;
  /** Closes it as its close button would, after which it leaves from where the finger let go. */
  readonly dismiss: () => void;
}

const asElement = (target: EventTarget | null): Element | null =>
  target instanceof Element ? target : target instanceof Node ? target.parentElement : null;

const keepsOwnGesture = (target: EventTarget | null, boundary: Element, input: Input) => {
  const own = input.kind === "touch" ? OWN_GESTURE : `${OWN_GESTURE}, ${SELECTS_TEXT}`;
  const element = asElement(target)?.closest(own);
  return element != null && boundary.contains(element);
};

const hasSelection = () => {
  const selection = globalThis.getSelection();
  return selection !== null && !selection.isCollapsed && selection.toString().length > 0;
};

/** True when any vertical scroller between the target and the sheet is scrolled past its top. */
const scrolledPastTop = (target: EventTarget | null, boundary: HTMLElement) => {
  for (let el = asElement(target); el !== null && el !== boundary; el = el.parentElement) {
    if (el.scrollTop > 0 && /^(?:auto|scroll)$/u.test(getComputedStyle(el).overflowY)) return true;
  }
  return false;
};

/** Without naming `TouchEvent`, which a desktop Firefox does not define. */
const isTouch = (event: Event): event is TouchEvent => "changedTouches" in event;

const findTouch = (list: TouchList, id: number): Touch | null => {
  for (const touch of list) if (touch.identifier === id) return touch;
  return null;
};

const translateOf = (sheet: HTMLElement) => {
  const { transform } = getComputedStyle(sheet);
  if (transform === "none" || transform === "") return 0;
  const y = new DOMMatrix(transform).m42;
  return Number.isFinite(y) ? y : 0;
};

/** Follows the finger on an open phone sheet. Returns what detaches it. */
export const attachSheetDrag = (parts: SheetParts, options: SheetOptions): (() => void) => {
  const { sheet, handle, body } = parts;
  let gesture: Gesture | null = null;
  let frame = 0;
  let pending: number | null = null;
  let span = 1;
  let settling: (() => void) | null = null;
  let suppressClick = false;
  let leaving = false;

  const place = (y: number) => {
    sheet.style.transform = `translate3d(0, ${y}px, 0)`;
    const backdrop = parts.backdrop();
    if (backdrop !== null) backdrop.style.opacity = String(Math.min(1, Math.max(0, 1 - y / span)));
  };

  const onFrame = () => {
    if (pending === null) {
      frame = 0;
      return;
    }
    place(pending);
    pending = null;
    frame = requestAnimationFrame(onFrame);
  };
  const schedule = (y: number) => {
    if (frame !== 0) {
      pending = y;
      return;
    }
    place(y);
    frame = requestAnimationFrame(onFrame);
  };
  const cancelFrame = () => {
    cancelAnimationFrame(frame);
    frame = 0;
    pending = null;
  };

  /** How the sheet and its backdrop go to their next place: `none` under a finger. */
  const ease = (timing: string) => {
    const backdrop = parts.backdrop();
    sheet.style.transition = timing === "none" ? timing : `transform ${timing}`;
    if (backdrop !== null)
      backdrop.style.transition = timing === "none" ? timing : `opacity ${timing}`;
  };

  /** Hands the sheet back to its stylesheet, which holds it open. */
  const release = () => {
    cancelFrame();
    sheet.removeAttribute("data-dragging");
    sheet.style.transform = "";
    sheet.style.transition = "";
    sheet.style.pointerEvents = "";
    const backdrop = parts.backdrop();
    if (backdrop === null) return;
    backdrop.style.opacity = "";
    backdrop.style.transition = "";
  };

  const cancelSettle = () => {
    settling?.();
    settling = null;
  };

  /** Closes a sheet that is off screen, and brings it back if its owner keeps it open (a draft to keep). */
  const leave = () => {
    options.dismiss();
    // A close goes through within a frame (Base UI then marks it ending); a kept one stays open.
    let check = requestAnimationFrame(() => {
      check = requestAnimationFrame(() => {
        settling = null;
        if (sheet.hasAttribute("data-ending-style") || !sheet.hasAttribute("data-open")) return;
        leaving = false;
        sheet.style.pointerEvents = "";
        settle(false, span, 0);
      });
    });
    settling = () => cancelAnimationFrame(check);
  };

  const settle = (dismiss: boolean, from: number, velocity: number) => {
    cancelSettle();
    cancelFrame();
    const reduced = globalThis.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const target = dismiss ? span : 0;
    const duration = settleDuration(from, target, velocity, span, reduced);
    sheet.removeAttribute("data-dragging");
    if (dismiss) {
      leaving = true;
      // Nothing on its way out takes a tap meant for what it uncovers.
      sheet.style.pointerEvents = "none";
      if (duration === 0) {
        place(target);
        leave();
        return;
      }
    } else if (duration === 0) {
      release();
      return;
    }
    place(from);
    void sheet.getBoundingClientRect();
    ease(`${duration}ms ${SETTLE_EASE}`);
    place(target);
    // A leaving sheet closes once it is off screen: closing re-renders and moves focus, which can hold
    // up the main thread long enough to stall a slide started alongside it. Its stylesheet then holds it there.
    const done = () => {
      cancelSettle();
      if (dismiss) leave();
      else release();
    };
    const onEnd = (event: TransitionEvent) => {
      if (event.target === sheet && event.propertyName === "transform") done();
    };
    sheet.addEventListener("transitionend", onEnd);
    const timer = setTimeout(done, duration + 80);
    settling = () => {
      sheet.removeEventListener("transitionend", onEnd);
      clearTimeout(timer);
    };
  };

  const detachWindow = () => {
    globalThis.removeEventListener("pointermove", onPointerMove);
    globalThis.removeEventListener("pointerup", onPointerUp);
  };

  const end = (g: Gesture) => {
    gesture = null;
    detachWindow();
    if (g.input.kind === "touch" && g.input.target !== null) {
      g.input.target.removeEventListener("touchend", onTouchEnd);
      g.input.target.removeEventListener("touchcancel", onTouchCancel);
    }
    if (g.input.kind === "pointer" && sheet.hasPointerCapture(g.input.id))
      sheet.releasePointerCapture(g.input.id);
  };

  /** A gesture the sheet did not take: one that caught it on the way back open lets it go on. */
  const letGo = (g: Gesture) => {
    if (g.caught) settle(false, g.offset, 0);
  };

  const cancel = () => {
    const g = gesture;
    if (g === null) return;
    end(g);
    if (g.mode === "drag") {
      suppressClick = true;
      settle(false, g.offset, 0);
    } else letGo(g);
  };

  const engage = (g: Gesture) => {
    g.mode = "drag";
    cancelSettle();
    sheet.setAttribute("data-dragging", "");
    ease("none");
    if (g.input.kind === "pointer") {
      try {
        sheet.setPointerCapture(g.input.id);
      } catch {
        // The pointer may already be gone; the window still hears it.
      }
    }
    // A button held under the finger lets go once the sheet takes the drag.
    const pressed = g.target?.closest("button");
    pressed?.dispatchEvent(
      new PointerEvent("pointercancel", {
        bubbles: true,
        pointerId: g.input.id,
        pointerType: g.input.kind === "pointer" ? g.input.type : "touch",
      }),
    );
  };

  const decide = (g: Gesture, dx: number, dy: number, cancelable: boolean): Mode => {
    if (Math.abs(dx) < g.slop && Math.abs(dy) < g.slop) return "undecided";
    if (Math.abs(dx) > Math.abs(dy) || !cancelable) return "ignore";
    if (g.surface === "body" && (dy < 0 || scrolledPastTop(g.target, sheet))) return "ignore";
    return "drag";
  };

  const track = (g: Gesture, x: number, y: number, time: number, cancelable: boolean) => {
    const dx = x - g.startX;
    const dy = y - g.startY;
    if (Math.max(Math.abs(dx), Math.abs(dy)) >= TAP_SLOP) g.travelled = true;
    if (g.mode === "ignore") return;
    if (g.mode === "undecided") {
      const next = decide(g, dx, dy, cancelable);
      if (next === "undecided") return;
      if (next === "ignore") {
        g.mode = "ignore";
        letGo(g);
        return;
      }
      engage(g);
    }
    const offset = clampOffset(g.startOffset + dy, g.span);
    if (y === g.currentY && offset === g.offset) return;
    g.currentY = y;
    recordSample(g.samples, y, time);
    g.offset = offset;
    schedule(offset);
  };

  const finish = (time: number) => {
    const g = gesture;
    if (g === null) return;
    end(g);
    if (g.travelled) suppressClick = true;
    if (g.mode !== "drag") {
      letGo(g);
      return;
    }
    cancelFrame();
    place(g.offset);
    const velocity = releaseVelocity(g.samples, time);
    const travel = releaseTravel(g.samples);
    const dismiss =
      options.dismissible() && shouldDismiss({ offset: g.offset, span: g.span, velocity, travel });
    settle(dismiss, g.offset, velocity);
  };

  const begin = (
    surface: Surface,
    target: EventTarget | null,
    x: number,
    y: number,
    time: number,
    input: Input,
  ): boolean => {
    if (gesture !== null || leaving || !options.dismissible()) return false;
    if (keepsOwnGesture(target, sheet, input) || (surface === "body" && hasSelection()))
      return false;
    span = Math.max(1, sheet.offsetHeight);
    const caught = settling !== null;
    const startOffset = caught ? translateOf(sheet) : 0;
    if (caught) {
      // Held where the finger caught it on its way back open.
      cancelSettle();
      ease("none");
      place(startOffset);
    }
    const element = asElement(target);
    const tappable = element?.closest(TAPPABLE) != null;
    gesture = {
      input,
      surface,
      target: element,
      startX: x,
      startY: y,
      startOffset,
      span,
      slop: tappable ? TAP_SLOP : DRAG_SLOP,
      caught,
      mode: "undecided",
      currentY: y,
      offset: startOffset,
      samples: [{ y, t: time }],
      travelled: false,
    };
    return true;
  };

  // Mouse and pen drag through pointer events.
  const pointerDown = (surface: Surface) => (event: PointerEvent) => {
    if (event.pointerType === "touch" || (event.pointerType === "mouse" && event.button !== 0))
      return;
    // A press whose release the window never heard (let go outside it) holds no gesture any more.
    if (gesture?.input.kind === "pointer") cancel();
    const input = { kind: "pointer", id: event.pointerId, type: event.pointerType } as const;
    if (!begin(surface, event.target, event.clientX, event.clientY, event.timeStamp, input)) return;
    globalThis.addEventListener("pointermove", onPointerMove);
    globalThis.addEventListener("pointerup", onPointerUp);
  };
  const onPointerMove = (event: PointerEvent) => {
    const g = gesture;
    if (g?.input.kind !== "pointer" || event.pointerId !== g.input.id) return;
    track(g, event.clientX, event.clientY, event.timeStamp, true);
  };
  const onPointerUp = (event: PointerEvent) => {
    if (gesture?.input.kind === "pointer" && event.pointerId === gesture.input.id)
      finish(event.timeStamp);
  };
  const onPointerCancel = (event: PointerEvent) => {
    // The sheet's own pointercancel to a held button is not the gesture's.
    if (
      gesture?.input.kind === "pointer" &&
      event.pointerId === gesture.input.id &&
      event.isTrusted
    )
      cancel();
  };

  // Touch drags through touch events: Firefox for Android cancels a touch's pointer events once it scrolls.
  const touchStart = (surface: Surface) => (event: TouchEvent) => {
    // A touch whose end never came (the browser took it) holds no gesture any more.
    if (gesture?.input.kind === "touch" && findTouch(event.touches, gesture.input.id) === null)
      cancel();
    if (event.touches.length > 1) {
      if (gesture?.input.kind === "touch" && gesture.mode === "undecided") {
        gesture.mode = "ignore";
        letGo(gesture);
      }
      return;
    }
    const touch = event.changedTouches.item(0);
    if (touch === null) return;
    const input = { kind: "touch", id: touch.identifier, target: event.target } as const;
    if (!begin(surface, event.target, touch.clientX, touch.clientY, event.timeStamp, input)) return;
    // A child removed mid-drag still hears its touch end.
    event.target?.addEventListener("touchend", onTouchEnd, { passive: true });
    event.target?.addEventListener("touchcancel", onTouchCancel, { passive: true });
  };
  const onTouchMove = (event: TouchEvent) => {
    const g = gesture;
    if (g?.input.kind !== "touch") return;
    if (event.touches.length > 1 && g.mode === "undecided") {
      g.mode = "ignore";
      letGo(g);
      return;
    }
    const touch = findTouch(event.touches, g.input.id);
    if (touch === null) return;
    // The browser already scrolls the body: that gesture is the scroller's.
    if (g.surface === "body" && !event.cancelable) {
      if (g.mode === "drag") cancel();
      else if (g.mode === "undecided") {
        g.mode = "ignore";
        letGo(g);
      }
      return;
    }
    track(g, touch.clientX, touch.clientY, event.timeStamp, event.cancelable);
    if (g.mode === "drag" && event.cancelable) event.preventDefault();
  };
  const onTouchEnd = (event: Event) => {
    const g = gesture;
    if (!isTouch(event) || g?.input.kind !== "touch") return;
    if (findTouch(event.changedTouches, g.input.id) !== null) finish(event.timeStamp);
  };
  const onTouchCancel = (event: Event) => {
    const g = gesture;
    if (!isTouch(event) || g?.input.kind !== "touch") return;
    if (findTouch(event.changedTouches, g.input.id) !== null) cancel();
  };

  const onStart = () => {
    suppressClick = false;
  };
  const onClick = (event: Event) => {
    if (!(event instanceof MouseEvent) || !shouldSuppressClick(suppressClick, event.detail)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    suppressClick = false;
  };
  // A touch's own implicit capture ends at its pointerup, before its touchend: only a mouse or pen's counts,
  // and only the sheet's: a pen's implicit capture on what it pressed is let go when the sheet takes it.
  const onLostCapture = (event: PointerEvent) => {
    if (
      event.target === sheet &&
      gesture?.input.kind === "pointer" &&
      event.pointerId === gesture.input.id
    ) {
      if (gesture.mode === "drag") cancel();
    }
  };
  const onHidden = () => {
    if (document.hidden) cancel();
  };

  const offs: Array<() => void> = [];
  const listen = (
    target: EventTarget,
    type: string,
    listener: (event: Event) => void,
    options: AddEventListenerOptions | boolean,
  ) => {
    target.addEventListener(type, listener, options);
    offs.push(() => target.removeEventListener(type, listener, options));
  };
  const pointer = (handler: (event: PointerEvent) => void) => (event: Event) => {
    if (event instanceof PointerEvent) handler(event);
  };
  const touch = (handler: (event: TouchEvent) => void) => (event: Event) => {
    if (isTouch(event)) handler(event);
  };
  listen(handle, "pointerdown", pointer(pointerDown("handle")), false);
  listen(body, "pointerdown", pointer(pointerDown("body")), false);
  listen(handle, "touchstart", touch(touchStart("handle")), { passive: true });
  listen(body, "touchstart", touch(touchStart("body")), { passive: true });
  listen(sheet, "touchmove", touch(onTouchMove), { passive: false });
  listen(sheet, "touchend", onTouchEnd, { passive: true });
  listen(sheet, "touchcancel", onTouchCancel, { passive: true });
  listen(sheet, "lostpointercapture", pointer(onLostCapture), false);
  listen(globalThis, "pointerdown", onStart, true);
  listen(globalThis, "touchstart", onStart, { capture: true, passive: true });
  listen(globalThis, "pointercancel", pointer(onPointerCancel), true);
  listen(globalThis, "blur", cancel, false);
  listen(document, "visibilitychange", onHidden, false);
  listen(globalThis, "click", onClick, true);

  return () => {
    for (const off of offs) off();
    if (gesture !== null) end(gesture);
    cancelSettle();
    // A sheet on its way out keeps the place it was thrown to.
    if (!leaving) release();
  };
};
