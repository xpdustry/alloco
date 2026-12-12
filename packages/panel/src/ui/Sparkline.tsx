/**
 * A small area chart over a window of time. Live, its x axis is a clock: the drawn paths move
 * left at a constant rate on the compositor (one transform per frame, no React render), trailing
 * the newest sample by one interval so each new point slides in from the right edge instead of
 * popping. The clock never runs past the newest sample: when samples stop it waits there, and
 * when they resume it speeds up for a moment to catch up. Reduced motion, or not live, it redraws
 * in place.
 */
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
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

/** The line moves a few pixels a second: about 30 frames a second is as smooth and costs less. */
const FRAME_MS = 30;

const ticks = new Set<(time: number) => void>();
let frame = 0;
let lastFrame = 0;

const loop = (time: number) => {
  frame = requestAnimationFrame(loop);
  if (time - lastFrame < FRAME_MS) return;
  lastFrame = time;
  for (const tick of ticks) tick(time);
};

/** One frame loop for every mounted chart, running only while one of them is moving. */
const onFrame = (tick: (time: number) => void) => {
  ticks.add(tick);
  if (frame === 0) frame = requestAnimationFrame(loop);
  return () => {
    ticks.delete(tick);
    if (ticks.size > 0) return;
    cancelAnimationFrame(frame);
    frame = 0;
  };
};

interface Geometry extends ClockGeometry {
  readonly stepMs: number;
  readonly lines: ReadonlyArray<Line>;
}

interface Hover {
  readonly left: number;
  readonly x: number;
  readonly top: number;
  readonly at: number;
  readonly values: ReadonlyArray<{ readonly line: Line; readonly value: number | null }>;
}

const sameHover = (a: Hover | null, b: Hover | null) =>
  a === b ||
  (a !== null &&
    b !== null &&
    a.left === b.left &&
    a.x === b.x &&
    a.top === b.top &&
    a.at === b.at &&
    a.values.every((each, index) => each.value === b.values[index]?.value));

/** The measured point closest to `at`, if one is within `reach`. */
const nearest = (points: ReadonlyArray<Point>, at: number, reach: number) => {
  let best: Measured | undefined;
  for (const point of points) {
    if (!isMeasured(point) || Math.abs(point.at - at) > reach) continue;
    if (best === undefined || Math.abs(point.at - at) < Math.abs(best.at - at)) best = point;
  }
  return best;
};

const inside = (box: DOMRect, at: { readonly x: number; readonly y: number }) =>
  at.x >= box.left && at.x <= box.right && at.y >= box.top && at.y <= box.bottom;

/** What the chart shows under a pointer at `clientX`, the right edge being at `edge`. */
const hoverOf = (box: DOMRect, now: Geometry, edge: number, clientX: number): Hover | null => {
  if (box.width === 0) return null;
  const fraction = Math.min(Math.max((clientX - box.left) / box.width, 0), 1);
  const start = edge - now.windowMs;
  const at = start + fraction * now.windowMs;
  const found = now.lines.map((line) => nearest(line.points, at, now.stepMs / 2));
  const snapped = found.find((point) => point !== undefined)?.at ?? at;
  const left = Math.min(Math.max((snapped - start) / now.windowMs, 0), 1);
  return {
    left,
    x: box.left + left * box.width,
    top: box.top,
    at: snapped,
    values: now.lines.map((line, index) => ({ line, value: found[index]?.value ?? null })),
  };
};

/** Outside the card, so a narrow or short card never clips it. */
function Tip({ hover, stamp }: { readonly hover: Hover; readonly stamp: (at: number) => string }) {
  const top = Math.max(8, hover.top);
  return createPortal(
    <div
      aria-hidden
      className="pointer-events-none fixed z-50 rounded-sm border border-border bg-popover px-1.5 py-1 text-2xs whitespace-nowrap text-popover-foreground tabular-nums shadow-md"
      style={
        hover.left > 0.5
          ? { top, right: Math.max(8, globalThis.innerWidth - hover.x + 8) }
          : { top, left: Math.max(8, hover.x + 8) }
      }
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

/**
 * Runs `tick` on the shared frame loop while `on` and `target` is on screen; `shown` runs first
 * whenever it comes back into view.
 */
const useFrames = (
  target: RefObject<HTMLElement | null>,
  on: boolean,
  tick: (time: number) => void,
  shown: () => void,
) => {
  const latest = useRef({ tick, shown });
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- hands the frame loop this render's callbacks, which read the newest geometry.
  useLayoutEffect(() => {
    latest.current = { tick, shown };
  });
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- keeps this chart on the shared frame loop while it moves and is on screen.
  useEffect(() => {
    const element = target.current;
    if (element === null || !on) return;
    const run = (time: number) => latest.current.tick(time);
    let stop: (() => void) | null = onFrame(run);
    const seen = new IntersectionObserver(([entry]) => {
      const visible = entry?.isIntersecting ?? true;
      if (visible && stop === null) {
        latest.current.shown();
        stop = onFrame(run);
      } else if (!visible && stop !== null) {
        stop();
        stop = null;
      }
    });
    seen.observe(element);
    return () => {
      seen.disconnect();
      stop?.();
    };
  }, [target, on]);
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
  const [hover, setHover] = useState<Hover | null>(null);
  const pointer = useRef<{ readonly x: number; readonly y: number } | null>(null);
  const [clock] = useState(() => new Clock());
  const geometry: Geometry = { moving, end, origin, span, windowMs, lagMs, stepMs, max, lines };
  const props = useRef(geometry);

  const refreshHover = () => {
    const box = root.current?.getBoundingClientRect();
    const at = pointer.current;
    // A resize or scroll can move the chart out from under a pointer that has not moved.
    if (at !== null && box !== undefined && !inside(box, at)) pointer.current = null;
    const now = props.current;
    const next =
      pointer.current === null || box === undefined
        ? null
        : hoverOf(box, now, clock.edge(now), pointer.current.x);
    setHover((previous) => (sameHover(previous, next) ? previous : next));
  };

  const place = (time: number) => {
    const element = layer.current;
    if (element === null) return;
    clock.advance(props.current, time);
    element.style.transform = clock.transform(props.current, time);
  };

  // The transform is only ever written here and by the frame loop, never by a render, so a redraw
  // cannot fight the clock. Each commit hands the loop the newest props before the browser paints.
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- feeds the frame loop the drawn geometry and notes when each newest sample arrived, which no render can know.
  useLayoutEffect(() => {
    const time = performance.now();
    clock.sample(moving, end);
    if (max !== props.current.max && moving) clock.rescale(props.current.max, time);
    props.current = geometry;
    place(time);
  });

  useFrames(
    root,
    moving,
    (time) => {
      place(time);
      if (pointer.current !== null) refreshHover();
    },
    () => clock.jump(),
  );
  useMoves(root, hover !== null, refreshHover);

  const point = (event: PointerEvent<HTMLDivElement>) => {
    pointer.current = { x: event.clientX, y: event.clientY };
    refreshHover();
  };

  return (
    <div
      ref={root}
      role="img"
      aria-label={label}
      className={cn("relative overflow-hidden", className)}
      onPointerMove={point}
      onPointerLeave={() => {
        pointer.current = null;
        setHover(null);
      }}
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
          <Tip hover={hover} stamp={stamp} />
        </>
      )}
    </div>
  );
}
