/**
 * A small area chart over a window of time. Live, its x axis is a clock: each 2 s sample starts a
 * single compositor-driven WAAPI glide (native refresh rate, zero JS frames between samples),
 * trailing the newest sample by one interval so each new point slides in from the right edge
 * instead of popping. The glide stops automatically at the newest sample when samples pause, and
 * catches up smoothly when they resume. Reduced motion, or not live, it redraws in place.
 */
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type PointerEvent,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";

import { cn } from "./cn.ts";
import { Clock, type Geometry as ClockGeometry } from "./sparklineClock.ts";

export type Tone = 1 | 2 | 3 | 4 | 5;

/** `value: null` breaks the line: nothing was measured there. */
export interface Point {
  readonly at: number;
  readonly value: number | null;
}

export interface Line {
  readonly key: string;
  readonly label: string;
  readonly tone: Tone;
  readonly points: ReadonlyArray<Point>;
  readonly format: (value: number) => string;
}

export const TONE: Readonly<Record<Tone, string>> = {
  1: "bg-chart-1",
  2: "bg-chart-2",
  3: "bg-chart-3",
  4: "bg-chart-4",
  5: "bg-chart-5",
};

/** Room above the ceiling and below zero, so a line at either stays visible inside the card edge. */
const TOP = 4;
const BOTTOM = 3;
const HEIGHT = 100;

const yOf = (value: number, max: number) =>
  HEIGHT - BOTTOM - (max > 0 ? Math.min(Math.max(value / max, 0), 1) : 0) * (HEIGHT - TOP - BOTTOM);

type Measured = { readonly at: number; readonly value: number };

const isMeasured = (point: Point): point is Measured =>
  point.value !== null && Number.isFinite(point.value) && Number.isFinite(point.at);

const runsOf = (points: ReadonlyArray<Point>) => {
  const runs: Array<Array<Measured>> = [];
  let run: Array<Measured> = [];
  for (const point of points) {
    if (isMeasured(point)) run.push(point);
    else {
      if (run.length > 0) runs.push(run);
      run = [];
    }
  }
  if (run.length > 0) runs.push(run);
  return runs;
};

const pathsOf = (points: ReadonlyArray<Point>, max: number, origin: number) => {
  let stroke = "";
  let fill = "";
  let dots = "";
  for (const run of runsOf(points)) {
    const xs = run.map((point) => ((point.at - origin) / 1000).toFixed(3));
    const ys = run.map((point) => yOf(point.value, max).toFixed(2));
    const line = xs.map((x, index) => `${index === 0 ? "M" : "L"}${x} ${ys[index]}`).join("");
    if (run.length === 1) dots += `${line}h0`;
    else {
      stroke += line;
      fill += `${line}V${HEIGHT}H${xs[0]}Z`;
    }
  }
  return { stroke, fill, dots };
};

const MOTION = "(prefers-reduced-motion: reduce)";

const subscribeMotion = (change: () => void) => {
  const query = globalThis.matchMedia?.(MOTION);
  query?.addEventListener("change", change);
  return () => query?.removeEventListener("change", change);
};

const useReducedMotion = () =>
  useSyncExternalStore(
    subscribeMotion,
    () => globalThis.matchMedia?.(MOTION).matches ?? false,
    () => false,
  );

/** Cubic ease-out matching `1 - (1 - t)^3` in sparklineClock.ts. */
const RESCALE_EASING = "cubic-bezier(0.33, 1, 0.68, 1)";

/** How often a hovered/pinned live readout refreshes while the chart glides underneath it. */
const READOUT_MS = 100;

const startGlide = (
  element: HTMLElement,
  clock: Clock,
  geometry: Geometry,
  time: number,
): Animation | null => {
  const { fromX, toX, catchUp, durationMs } = clock.glide(geometry, time);
  const to = `translate3d(${toX.toFixed(4)}%,0,0)`;
  element.style.transform = to;
  if (durationMs <= 0 || typeof element.animate !== "function") return null;
  const keyframes: Array<Keyframe> =
    catchUp === null
      ? [{ transform: `translate3d(${fromX.toFixed(4)}%,0,0)` }, { transform: to }]
      : [
          { transform: `translate3d(${fromX.toFixed(4)}%,0,0)`, offset: 0 },
          { transform: `translate3d(${catchUp.x.toFixed(4)}%,0,0)`, offset: catchUp.offset },
          { transform: to, offset: 1 },
        ];
  return element.animate(keyframes, { duration: durationMs, easing: "linear" });
};

const startRescale = (
  element: HTMLElement,
  clock: Clock,
  geometry: Geometry,
  time: number,
): Animation | null => {
  const plan = clock.rescalePlan(geometry, time);
  if (plan === null || typeof element.animate !== "function") return null;
  return element.animate([{ scale: `1 ${plan.fromScaleY.toFixed(4)}` }, { scale: "1 1" }], {
    duration: plan.durationMs,
    easing: RESCALE_EASING,
  });
};

interface Geometry extends ClockGeometry {
  readonly stepMs: number;
  readonly lines: ReadonlyArray<Line>;
}

/**
 * What the readout follows: a mouse over the chart, a finger drawn across it, or the sample that
 * finger was lifted from, which stays picked as the chart moves on.
 */
type Aim =
  | { readonly by: "mouse"; readonly x: number; readonly y: number }
  | { readonly by: "finger"; readonly x: number; readonly y: number }
  | { readonly by: "pin"; readonly at: number; readonly values: Hover["values"] };

interface Hover {
  readonly touch: boolean;
  /** Whether the chart itself is in view: a picked sample outlives scrolling away, its box does not. */
  readonly seen: boolean;
  /** Whether a live chart has carried the picked sample off its left edge. Its values stay. */
  readonly past: boolean;
  readonly left: number;
  readonly x: number;
  readonly top: number;
  /** Where the readout goes instead when a sticky header is in its way above. */
  readonly below: number | null;
  readonly at: number;
  readonly values: ReadonlyArray<{ readonly line: Line; readonly value: number | null }>;
}

const sameHover = (a: Hover | null, b: Hover | null) =>
  a === b ||
  (a !== null &&
    b !== null &&
    a.touch === b.touch &&
    a.seen === b.seen &&
    a.past === b.past &&
    a.left === b.left &&
    a.x === b.x &&
    a.top === b.top &&
    a.below === b.below &&
    a.at === b.at &&
    a.values.every((each, index) => each.value === b.values[index]?.value));

/** Touch and pen draw across the chart and leave a sample picked. A mouse only hovers. */
const drawing = (event: PointerEvent) =>
  event.pointerType === "touch" || event.pointerType === "pen";

/** The measured point since `from` closest to `at`, if one is within `reach`. */
const nearest = (points: ReadonlyArray<Point>, at: number, reach: number, from: number) => {
  let best: Measured | undefined;
  for (const point of points) {
    if (!isMeasured(point) || point.at < from || Math.abs(point.at - at) > reach) continue;
    if (best === undefined || Math.abs(point.at - at) < Math.abs(best.at - at)) best = point;
  }
  return best;
};

const inside = (box: DOMRect, at: { readonly x: number; readonly y: number }) =>
  at.x >= box.left && at.x <= box.right && at.y >= box.top && at.y <= box.bottom;

/** Whether the middle of `root` is on screen, not scrolled away or under a sticky header. */
const inView = (root: HTMLElement, box: DOMRect) => {
  const top = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
  return top !== null && root.contains(top);
};

/** Room for the tallest readout, kept below the top of the screen. */
const TALLEST = 72;

/** Whether a sticky header, or the top of the screen, takes the room above the chart. */
const headed = (box: DOMRect) => {
  const above = document.elementFromPoint(box.left + box.width / 2, box.top - TALLEST);
  return above === null || above.closest("header") !== null;
};

/** What the chart shows for `aim`, the right edge being at `edge`. */
const hoverOf = (root: HTMLElement, now: Geometry, edge: number, aim: Aim): Hover | null => {
  const box = root.getBoundingClientRect();
  if (box.width === 0) return null;
  const start = edge - now.windowMs;
  const at =
    aim.by === "pin"
      ? aim.at
      : start + Math.min(Math.max((aim.x - box.left) / box.width, 0), 1) * now.windowMs;
  const found = now.lines.map((line) => nearest(line.points, at, now.stepMs / 2, start));
  const snapped = found.find((point) => point !== undefined)?.at ?? at;
  const left = Math.min(Math.max((snapped - start) / now.windowMs, 0), 1);
  return {
    touch: aim.by !== "mouse",
    seen: aim.by !== "pin" || inView(root, box),
    past: at < start,
    left,
    x: box.left + left * box.width,
    // A finger drawn up over the card pushes the readout ahead of it.
    top: aim.by === "finger" ? Math.min(box.top, aim.y - FINGER) : box.top,
    below: aim.by === "pin" && headed(box) ? box.bottom : null,
    at: aim.by === "pin" ? aim.at : snapped,
    values:
      aim.by === "pin"
        ? aim.values
        : now.lines.map((line, index) => ({ line, value: found[index]?.value ?? null })),
  };
};

/** How far above its centre a finger covers the screen. */
const FINGER = 24;
/** How far above the chart, or that finger, its readout sits. */
const CLEAR = 10;
const MARGIN = 8;

const tipStyle = (hover: Hover): CSSProperties => {
  const width = globalThis.innerWidth;
  if (hover.touch) {
    // Shifted by the same share of its own width as of the screen's, it never leaves either side.
    const share = Math.min(Math.max(hover.x / width, 0), 1);
    return {
      left: MARGIN + share * (width - 2 * MARGIN),
      ...(hover.below === null
        ? { bottom: document.documentElement.clientHeight - Math.max(hover.top - CLEAR, TALLEST) }
        : { top: hover.below + CLEAR }),
      translate: `${-share * 100}%`,
    };
  }
  const top = Math.max(MARGIN, hover.top);
  return hover.left > 0.5
    ? { top, right: Math.max(MARGIN, width - hover.x + MARGIN) }
    : { top, left: Math.max(MARGIN, hover.x + MARGIN) };
};

/** Outside the card, so a narrow or short card never clips it. */
function Tip({ hover, stamp }: { readonly hover: Hover; readonly stamp: (at: number) => string }) {
  return createPortal(
    <div
      aria-hidden
      data-slot="chart-tip"
      className={cn(
        "pointer-events-none fixed z-50 border border-border bg-popover whitespace-nowrap text-popover-foreground tabular-nums shadow-md",
        hover.touch
          ? "animate-in rounded-md px-2.5 py-1.5 text-xs duration-150 fade-in motion-reduce:animate-none"
          : "rounded-sm px-1.5 py-1 text-2xs",
      )}
      style={tipStyle(hover)}
    >
      <div className="text-muted-foreground">{stamp(hover.at)}</div>
      {hover.values.map(({ line, value }) => (
        <div key={line.key} className="flex items-center gap-1.5">
          <span aria-hidden className={cn("size-1.5 rounded-xs", TONE[line.tone])} />
          {line.label} {value === null ? "–" : line.format(value)}
        </div>
      ))}
    </div>,
    document.body,
  );
}

/** Tracks whether `target` is on screen so off-screen live charts pause their compositor animations. */
const useOnScreen = (
  target: RefObject<HTMLElement | null>,
  on: boolean,
  onChange: (visible: boolean) => void,
) => {
  const latest = useRef(onChange);
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- hands the observer this render's callback.
  useLayoutEffect(() => {
    latest.current = onChange;
  });
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- pauses compositor animations while scrolled out of view and jumps back when visible again.
  useEffect(() => {
    const element = target.current;
    if (element === null || !on) return;
    const seen = new IntersectionObserver(([entry]) => {
      latest.current(entry?.isIntersecting ?? true);
    });
    seen.observe(element);
    return () => seen.disconnect();
  }, [target, on]);
};

/** Refreshes a hovered or pinned readout while a live chart glides underneath it. */
const useReadoutTick = (on: boolean, tick: () => void) => {
  const latest = useRef(tick);
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- hands the interval this render's callback.
  useLayoutEffect(() => {
    latest.current = tick;
  });
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- keeps a visible hover readout in sync with a live gliding chart without waking JS when unhovered.
  useEffect(() => {
    if (!on) return;
    const timer = setInterval(() => latest.current(), READOUT_MS);
    return () => clearInterval(timer);
  }, [on]);
};

/** Calls `moved` whenever `target` may have moved on screen (a scroll or a resize) while `on`. */
const useMoves = (target: RefObject<HTMLElement | null>, on: boolean, moved: () => void) => {
  const latest = useRef(moved);
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- hands the listeners this render's callback.
  useLayoutEffect(() => {
    latest.current = moved;
  });
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- follows scrolls and resizes while the tooltip, which sits outside the card, has to stay on the chart.
  useEffect(() => {
    const element = target.current;
    if (element === null || !on) return;
    const follow = () => latest.current();
    globalThis.addEventListener("scroll", follow, { capture: true, passive: true });
    globalThis.addEventListener("resize", follow, { passive: true });
    const resized = new ResizeObserver(follow);
    resized.observe(element);
    return () => {
      globalThis.removeEventListener("scroll", follow, { capture: true });
      globalThis.removeEventListener("resize", follow);
      resized.disconnect();
    };
  }, [target, on]);
};

/** A finger on a chart, and whether it has shown that it reads the chart rather than scrolls. */
interface Press {
  readonly id: number;
  readonly x: number;
  readonly y: number;
  readonly since: number;
  /** What was aimed at before, put back if this turns out to be a scroll. */
  readonly before: Aim | null;
  claimed: boolean;
}

/** Below this a press has not gone anywhere yet. The browser starts scrolling a little later. */
const STILL_PX = 8;
/** A finger resting this long reads the chart, wherever it goes next. */
const REST_MS = 250;
/** How much further up or down than sideways a flick goes before it is a scroll. */
const STEEP = 2;

const claims = (press: Press, x: number, y: number, time: number) => {
  const across = Math.abs(x - press.x);
  const along = Math.abs(y - press.y);
  if (time - press.since > REST_MS) return true;
  return Math.hypot(across, along) >= STILL_PX && along < across * STEEP;
};

/** Sent from a chart that claims a press: any other readout closes for good. */
const CLAIMED = "alloco:chart-claimed";

/**
 * Keeps a press that reads `target` from scrolling the page. Left to itself the browser takes any
 * drag that strays from the horizontal, and no finger draws a straight line.
 */
const useClaims = (target: RefObject<HTMLElement | null>, press: RefObject<Press | null>) => {
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- React's own touch listeners are passive, and only an active one can hold back a scroll.
  useEffect(() => {
    const element = target.current;
    if (element === null) return;
    const moved = (event: TouchEvent) => {
      const held = press.current;
      const [finger, second] = event.touches;
      if (held === null || finger === undefined || second !== undefined) return;
      if (!held.claimed && claims(held, finger.clientX, finger.clientY, event.timeStamp)) {
        held.claimed = true;
        element.dispatchEvent(new Event(CLAIMED, { bubbles: true }));
      }
      if (held.claimed && event.cancelable) event.preventDefault();
    };
    element.addEventListener("touchmove", moved, { passive: false });
    return () => element.removeEventListener("touchmove", moved);
  }, [target, press]);
};

/**
 * Tells `on` chart's readout about presses elsewhere: one held on another chart, one the browser
 * turned into a scroll, and one that ended or that another chart claimed.
 */
const usePressOutside = (
  target: RefObject<HTMLElement | null>,
  on: boolean,
  heard: (press: "chart" | "scroll" | "ended") => void,
) => {
  const latest = useRef(heard);
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- hands the listeners this render's callback.
  useLayoutEffect(() => {
    latest.current = heard;
  });
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- listens to the page outside the chart while its readout is open.
  useEffect(() => {
    if (!on) return;
    const listening = new AbortController();
    const listen = (
      type: "pointerdown" | "pointercancel" | "pointerup" | typeof CLAIMED,
      press: (at: Element) => void,
    ) =>
      document.addEventListener(
        type,
        ({ target: at }) => {
          if (at instanceof Element && target.current?.contains(at) !== true) press(at);
        },
        { capture: true, signal: listening.signal },
      );
    listen("pointerdown", (at) => {
      if (at.closest("[data-slot=chart]") !== null) latest.current("chart");
    });
    listen("pointercancel", () => latest.current("scroll"));
    listen("pointerup", () => latest.current("ended"));
    listen(CLAIMED, () => latest.current("ended"));
    return () => listening.abort();
  }, [target, on]);
};

/** What `root` shows under a mouse, under a finger, or at the sample a finger picked. */
const useReadout = (
  root: RefObject<HTMLElement | null>,
  read: (element: HTMLElement, aim: Aim) => Hover | null,
) => {
  const [hover, setHover] = useState<Hover | null>(null);
  const aim = useRef<Aim | null>(null);
  const press = useRef<Press | null>(null);
  const aside = useRef(false);
  const refreshHover = () => {
    const element = root.current;
    const at = aim.current;
    // A resize or scroll can move the chart out from under a mouse that has not moved.
    const off = at?.by === "mouse" && element && !inside(element.getBoundingClientRect(), at);
    const found = element === null || at === null || off ? null : read(element, at);
    if (found === null) aim.current = null;
    const next = found === null ? null : { ...found, seen: found.seen && !aside.current };
    setHover((previous) => (sameHover(previous, next) ? previous : next));
    return next;
  };

  const aimAt = (next: Aim | null) => {
    aim.current = next;
    return refreshHover();
  };

  useMoves(root, hover !== null, refreshHover);
  usePressOutside(root, hover?.touch === true, (press) => {
    // Another chart's readout takes over while it is held, and for good unless that was a scroll.
    aside.current = press === "chart";
    if (press === "ended") aimAt(null);
    else refreshHover();
  });

  useClaims(root, press);

  const pick = (picked: Hover | null) =>
    aimAt(picked === null ? null : { by: "pin", at: picked.at, values: picked.values });
  const down = (event: PointerEvent<HTMLDivElement>) => {
    if (!drawing(event) || !event.isPrimary) return;
    aside.current = false;
    const { pointerId: id, clientX: x, clientY: y, timeStamp: since } = event;
    press.current = { id, x, y, since, before: aim.current, claimed: false };
    aimAt({ by: "finger", x, y });
  };
  const move = (event: PointerEvent<HTMLDivElement>) => {
    const { clientX: x, clientY: y } = event;
    if (!drawing(event)) aimAt({ by: "mouse", x, y });
    else if (press.current?.id === event.pointerId) aimAt({ by: "finger", x, y });
  };
  const up = (event: PointerEvent<HTMLDivElement>) => {
    if (press.current?.id !== event.pointerId) return;
    press.current = null;
    pick(aimAt({ by: "finger", x: event.clientX, y: event.clientY }));
  };
  /**
   * The browser took the press to scroll the page: put back what it interrupted. One the chart had
   * claimed ends where it was instead.
   */
  const cancel = (event: PointerEvent) => {
    const ended = press.current;
    if (ended?.id !== event.pointerId) return;
    press.current = null;
    if (ended.claimed) pick(refreshHover());
    else aimAt(ended.before);
  };

  const leave = (event: PointerEvent) => {
    if (!drawing(event)) aimAt(null);
  };

  return {
    hover,
    /** Reads the chart again if anything is aimed at it. */
    refresh: () => {
      if (aim.current !== null) refreshHover();
    },
    handlers: {
      onPointerDown: down,
      onPointerMove: move,
      onPointerUp: up,
      onPointerCancel: cancel,
      onPointerLeave: leave,
    },
  };
};

const sameClockGeometry = (a: ClockGeometry, b: ClockGeometry) =>
  a.moving === b.moving &&
  a.end === b.end &&
  a.origin === b.origin &&
  a.span === b.span &&
  a.windowMs === b.windowMs &&
  a.lagMs === b.lagMs &&
  a.max === b.max;

/** Drives the chart layer's compositor WAAPI glide and y-axis rescale, pausing while off-screen. */
const useGlide = (
  rootRef: RefObject<HTMLElement | null>,
  layerRef: RefObject<HTMLElement | null>,
  clock: Clock,
  geometry: Geometry,
  propsRef: RefObject<Geometry>,
  onUpdate: () => void,
) => {
  const glideAnim = useRef<Animation | null>(null);
  const rescaleAnim = useRef<Animation | null>(null);
  const visible = useRef(true);
  const synced = useRef(false);

  const stopGlide = () => {
    glideAnim.current?.cancel();
    glideAnim.current = null;
  };

  const stopRescale = () => {
    rescaleAnim.current?.cancel();
    rescaleAnim.current = null;
  };

  const sync = (time: number, rescaled: boolean) => {
    const element = layerRef.current;
    if (element === null) return;
    stopGlide();
    const now = propsRef.current;
    clock.advance(now, time);
    if (!now.moving || typeof element.animate !== "function") {
      visible.current = true;
      stopRescale();
      element.style.transform = clock.transform(now, time);
      return;
    }
    if (!visible.current) {
      stopRescale();
      return;
    }
    glideAnim.current = startGlide(element, clock, now, time);
    if (rescaled) {
      stopRescale();
      rescaleAnim.current = startRescale(element, clock, now, time);
    }
  };

  // Start or replace the compositor glide before paint on each geometry commit. Ignore hover-only
  // re-renders so pointer moves do not restart running animations.
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- updates compositor animations and notes when each newest sample arrived, which no render can know.
  useLayoutEffect(() => {
    const prev = propsRef.current;
    if (synced.current && sameClockGeometry(prev, geometry)) {
      propsRef.current = geometry;
      if (prev.lines !== geometry.lines) onUpdate();
      return;
    }
    const time = performance.now();
    clock.advance(prev, time);
    clock.sample(geometry.moving, geometry.end);
    const rescaled = synced.current && geometry.max !== prev.max && geometry.moving;
    if (rescaled) clock.rescale(prev.max, time);
    propsRef.current = geometry;
    synced.current = true;
    sync(time, rescaled);
    if (!geometry.moving) onUpdate();
  });

  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- cancels WAAPI animations on unmount.
  useEffect(
    () => () => {
      glideAnim.current?.cancel();
      glideAnim.current = null;
      rescaleAnim.current?.cancel();
      rescaleAnim.current = null;
    },
    [],
  );

  useOnScreen(rootRef, geometry.moving, (seen) => {
    if (seen === visible.current) return;
    visible.current = seen;
    if (!seen) {
      stopGlide();
      stopRescale();
      return;
    }
    clock.jump();
    sync(performance.now(), true);
  });
};

export function Sparkline({
  lines,
  max,
  seconds,
  end,
  live,
  lagMs,
  stepMs,
  label,
  stamp,
  className,
}: {
  readonly lines: ReadonlyArray<Line>;
  readonly max: number;
  readonly seconds: number;
  /** The newest sample's time live, or the window's end. */
  readonly end: number;
  readonly live: boolean;
  /** How far the live edge trails the newest sample: about one sampling interval. */
  readonly lagMs: number;
  /** How far apart points are: hovering further than half of it from one shows nothing. */
  readonly stepMs: number;
  readonly label: string;
  readonly stamp: (at: number) => string;
  readonly className?: string;
}) {
  const id = `spark${useId().replace(/[^\w-]/g, "")}`;
  const root = useRef<HTMLDivElement>(null);
  const layer = useRef<HTMLDivElement>(null);
  const reduced = useReducedMotion();
  const moving = live && !reduced;
  const windowMs = seconds * 1000;
  const first = Math.min(...lines.map((line) => line.points[0]?.at ?? end));
  const origin = Math.min(first, end - windowMs - lagMs);
  const span = Math.max(1, end - origin);
  const [clock] = useState(() => new Clock());
  const geometry: Geometry = { moving, end, origin, span, windowMs, lagMs, stepMs, max, lines };
  const props = useRef(geometry);
  const { hover, refresh, handlers } = useReadout(root, (element, aim) => {
    clock.advance(props.current, performance.now());
    return hoverOf(element, props.current, clock.edge(props.current), aim);
  });

  useGlide(root, layer, clock, geometry, props, refresh);
  useReadoutTick(moving && hover !== null, refresh);

  return (
    <div
      ref={root}
      data-slot="chart"
      role="img"
      aria-label={label}
      className={cn("relative touch-pan-y touch-pinch-zoom overflow-hidden select-none", className)}
      {...handlers}
    >
      <div
        ref={layer}
        aria-hidden
        className="absolute inset-y-0 left-0 will-change-transform"
        style={{
          width: `${(span / windowMs) * 100}%`,
          transformOrigin: `0 ${((HEIGHT - BOTTOM) / HEIGHT) * 100}%`,
        }}
      >
        <svg
          className="size-full overflow-visible"
          viewBox={`0 0 ${(span / 1000).toFixed(3)} ${HEIGHT}`}
          preserveAspectRatio="none"
        >
          <defs>
            {lines.map((line) => (
              <linearGradient key={line.key} id={`${id}-${line.key}`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={`var(--chart-${line.tone})`} stopOpacity="0.3" />
                <stop offset="100%" stopColor={`var(--chart-${line.tone})`} stopOpacity="0.02" />
              </linearGradient>
            ))}
          </defs>
          {lines.toReversed().map((line) => {
            const paths = pathsOf(line.points, max, origin);
            return (
              <g key={line.key}>
                <path d={paths.fill} fill={`url(#${id}-${line.key})`} />
                <path
                  d={paths.stroke}
                  fill="none"
                  stroke={`var(--chart-${line.tone})`}
                  strokeWidth={1.5}
                  strokeLinejoin="round"
                  vectorEffect="non-scaling-stroke"
                />
                <path
                  d={paths.dots}
                  fill="none"
                  stroke={`var(--chart-${line.tone})`}
                  strokeWidth={5}
                  strokeLinecap="round"
                  vectorEffect="non-scaling-stroke"
                />
              </g>
            );
          })}
        </svg>
      </div>
      {hover === null ? null : (
        <>
          <div
            aria-hidden
            hidden={hover.past}
            className="pointer-events-none absolute inset-y-0 w-px bg-foreground/30"
            style={{ left: `${hover.left * 100}%` }}
          >
            {hover.values.map(({ line, value }) =>
              value === null ? null : (
                <span
                  key={line.key}
                  className={cn(
                    "absolute left-1/2 size-1.5 -translate-1/2 rounded-full ring-1 ring-background",
                    TONE[line.tone],
                  )}
                  style={{ top: `${yOf(value, max)}%` }}
                />
              ),
            )}
          </div>
          {hover.seen ? <Tip hover={hover} stamp={stamp} /> : null}
        </>
      )}
    </div>
  );
}
