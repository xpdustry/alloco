import { cn } from "./cn.ts";
import { nextCeiling, peakOf } from "./sparklineCeiling.ts";
import { Clock, type Geometry as ClockGeometry } from "./sparklineClock.ts";

type Tone = 1 | 2 | 3 | 4 | 5;

/** `value: null` breaks the line: nothing was measured there. */
interface Point {
  readonly at: number;
  readonly value: number | null;
}

interface Line {
  readonly key: string;
  readonly label: string;
  readonly tone: Tone;
  readonly points: ReadonlyArray<Point>;
  readonly format: (value: number) => string;
}

interface Chart {
  readonly lines: ReadonlyArray<Line>;
  readonly max: number;
  /** Lets the ceiling follow the peak shown, from `max` up. */
  readonly fits: boolean;
  readonly seconds: number;
  /** The newest sample's time live, or the window's end. */
  readonly end: number;
  readonly live: boolean;
  /** How far the live edge trails the newest sample: about one sampling interval. */
  readonly lagMs: number;
  /** How far apart points are: hovering further than half of it from one shows nothing. */
  readonly stepMs: number;
  readonly stamp: (at: number) => string;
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

/** How often an open readout refreshes while the chart glides under it. */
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
  if (durationMs <= 0) return null;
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
  if (plan === null) return null;
  return element.animate(
    plan.scales.map((scaleY) => ({ scale: `1 ${scaleY.toFixed(4)}` })),
    { duration: plan.durationMs, easing: "linear" },
  );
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

const tipStyle = (hover: Hover): Readonly<Record<string, number | string>> => {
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

const sameClockGeometry = (a: ClockGeometry, b: ClockGeometry) =>
  a.moving === b.moving &&
  a.end === b.end &&
  a.origin === b.origin &&
  a.span === b.span &&
  a.windowMs === b.windowMs &&
  a.lagMs === b.lagMs &&
  a.max === b.max;

const SVG = "http://www.w3.org/2000/svg";

const svg = (name: string, attributes: Readonly<Record<string, string>>) => {
  const node = document.createElementNS(SVG, name);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  return node;
};

const box = (className: string, name = "div") => {
  const node = document.createElement(name);
  node.className = className;
  return node;
};

const styled = (node: HTMLElement, style: Readonly<Record<string, number | string>>) => {
  node.removeAttribute("style");
  for (const [key, value] of Object.entries(style))
    node.style.setProperty(key, typeof value === "number" ? `${value}px` : value);
};

const swatch = (size: string, tone: Tone) => {
  const node = box(cn(size, "rounded-xs", TONE[tone]), "span");
  node.ariaHidden = "true";
  return node;
};

let drawn = 0;

/** The chart's own drawing: two paths and a gradient for each line, scaled by one layer. */
const drawingOf = (root: HTMLElement, lines: ReadonlyArray<Line>) => {
  drawn += 1;
  const id = `spark${drawn}`;
  const layer = box("absolute inset-y-0 left-0 will-change-transform");
  layer.ariaHidden = "true";
  layer.style.transformOrigin = `0 ${((HEIGHT - BOTTOM) / HEIGHT) * 100}%`;
  const picture = svg("svg", {
    class: "size-full overflow-visible",
    preserveAspectRatio: "none",
  });
  const defs = svg("defs", {});
  picture.append(defs);
  const paths = new Map<string, { fill: Element; stroke: Element; dots: Element }>();
  for (const { key, tone } of lines.toReversed()) {
    const ink = `var(--chart-${tone})`;
    const gradient = svg("linearGradient", {
      id: `${id}-${key}`,
      x1: "0",
      y1: "0",
      x2: "0",
      y2: "1",
    });
    gradient.append(
      svg("stop", { offset: "0%", "stop-color": ink, "stop-opacity": "0.3" }),
      svg("stop", { offset: "100%", "stop-color": ink, "stop-opacity": "0.02" }),
    );
    defs.append(gradient);
    const line = { fill: "none", stroke: ink, "vector-effect": "non-scaling-stroke" };
    const group = {
      fill: svg("path", { fill: `url(#${id}-${key})` }),
      stroke: svg("path", { ...line, "stroke-width": "1.5", "stroke-linejoin": "round" }),
      dots: svg("path", { ...line, "stroke-width": "5", "stroke-linecap": "round" }),
    };
    picture.append(group.fill, group.stroke, group.dots);
    paths.set(key, group);
  }
  layer.append(picture);
  root.append(layer);
  return {
    layer,
    draw: (now: Geometry) => {
      layer.style.width = `${(now.span / now.windowMs) * 100}%`;
      picture.setAttribute("viewBox", `0 0 ${(now.span / 1000).toFixed(3)} ${HEIGHT}`);
      for (const line of now.lines) {
        const { fill, stroke, dots } = pathsOf(line.points, now.max, now.origin);
        const group = paths.get(line.key);
        group?.fill.setAttribute("d", fill);
        group?.stroke.setAttribute("d", stroke);
        group?.dots.setAttribute("d", dots);
      }
    },
  };
};

/** The line under the pointer, and the readout beside it. */
const readoutOf = (root: HTMLElement) => {
  const rule = box("pointer-events-none absolute inset-y-0 w-px bg-foreground/30");
  rule.ariaHidden = "true";
  // Outside the card, so a narrow or short card never clips it.
  const tip = box("");
  tip.ariaHidden = "true";
  tip.dataset["slot"] = "chart-tip";
  const hide = () => {
    rule.remove();
    tip.remove();
  };
  return {
    hide,
    show: (hover: Hover, max: number, stamp: (at: number) => string) => {
      rule.hidden = hover.past;
      rule.style.left = `${hover.left * 100}%`;
      rule.replaceChildren(
        ...hover.values.flatMap(({ line, value }) => {
          if (value === null) return [];
          const dot = box(
            cn(
              "absolute left-1/2 size-1.5 -translate-1/2 rounded-full ring-1 ring-background",
              TONE[line.tone],
            ),
            "span",
          );
          dot.style.top = `${yOf(value, max)}%`;
          return [dot];
        }),
      );
      if (rule.parentNode !== root) root.append(rule);
      if (!hover.seen) return tip.remove();
      tip.className = cn(
        "pointer-events-none fixed z-50 border border-border bg-popover whitespace-nowrap text-popover-foreground tabular-nums shadow-md",
        hover.touch
          ? "animate-in rounded-md px-2.5 py-1.5 text-xs duration-150 fade-in motion-reduce:animate-none"
          : "rounded-sm px-1.5 py-1 text-2xs",
      );
      const time = box("text-muted-foreground");
      time.textContent = stamp(hover.at);
      tip.replaceChildren(
        time,
        ...hover.values.map(({ line, value }) => {
          const row = box("flex items-center gap-1.5");
          row.append(
            swatch("size-1.5", line.tone),
            `${line.label} ${value === null ? "–" : line.format(value)}`,
          );
          return row;
        }),
      );
      styled(tip, tipStyle(hover));
      if (tip.parentNode === null) document.body.append(tip);
    },
  };
};

/** Glides the drawing along with the clock, and eases it to a new ceiling. */
const glideOf = (layer: HTMLElement, clock: Clock) => {
  let gliding: Animation | null = null;
  let rescaling: Animation | null = null;
  const stopGlide = () => {
    gliding?.cancel();
    gliding = null;
  };
  const stopRescale = () => {
    rescaling?.cancel();
    rescaling = null;
  };
  const stop = () => {
    stopGlide();
    stopRescale();
  };
  return {
    stop,
    sync: (now: Geometry, visible: boolean, time: number, rescaled: boolean) => {
      stopGlide();
      clock.advance(now, time);
      if (!now.moving) {
        stopRescale();
        layer.style.transform = clock.transform(now, time);
        return;
      }
      if (!visible) return stopRescale();
      gliding = startGlide(layer, clock, now, time);
      if (!rescaled) return;
      stopRescale();
      rescaling = startRescale(layer, clock, now, time);
    },
  };
};

/** Sent from a chart that claims a press: any other readout closes for good. */
const CLAIMED = "alloco:chart-claimed";

/** How long a chart's peak must stay low before its ceiling drops. */
const HOLD_MS = 4000;

/** Holds the ceiling through dips, and starts over for a new range. */
const ceilingFor = () => {
  let held: { readonly seconds: number; readonly ceiling: number } | null = null;
  return ({ lines, end, seconds, live, lagMs }: Chart) => {
    const from = end - seconds * 1000 - (live ? lagMs : 0);
    const columns = lines.map(({ points }) => points);
    const ceiling = nextCeiling(
      held?.seconds === seconds ? held.ceiling : null,
      peakOf(from, ...columns),
      peakOf(from - HOLD_MS, ...columns),
    );
    held = { seconds, ceiling };
    return ceiling;
  };
};

const geometryOf = (chart: Chart, still: boolean): Geometry => {
  const { lines, max, end, lagMs, stepMs } = chart;
  const windowMs = chart.seconds * 1000;
  const first = Math.min(...lines.map((line) => line.points[0]?.at ?? end));
  const origin = Math.min(first, end - windowMs - lagMs);
  const span = Math.max(1, end - origin);
  return { moving: chart.live && !still, end, origin, span, windowMs, lagMs, stepMs, max, lines };
};

/** Follows a mouse over the chart, or a finger across it, and keeps the sample it picked. */
const watchPointer = (
  root: HTMLElement,
  { signal }: AbortController,
  read: (aim: Aim) => Hover | null,
  shown: (hover: Hover | null) => void,
) => {
  let aim: Aim | null = null;
  let press: Press | null = null;
  let aside = false;
  let hover: Hover | null = null;
  let around: AbortController | null = null;

  const refresh = () => {
    // A resize or scroll can move the chart out from under a mouse that has not moved.
    const off = aim?.by === "mouse" && !inside(root.getBoundingClientRect(), aim);
    const found = aim === null || off ? null : read(aim);
    if (found === null) aim = null;
    const next = found === null ? null : { ...found, seen: found.seen && !aside };
    if (!sameHover(hover, next)) {
      hover = next;
      follow();
      shown(next);
    }
    return next;
  };
  const aimAt = (next: Aim | null) => {
    aim = next;
    return refresh();
  };
  const heard = (kind: "chart" | "scroll" | "ended") => {
    if (hover?.touch !== true) return;
    // Another chart's readout takes over while it is held, and for good unless that was a scroll.
    aside = kind === "chart";
    if (kind === "ended") aimAt(null);
    else refresh();
  };
  /** Listens to the page only while a readout is open. */
  const follow = () => {
    if (hover === null) {
      around?.abort();
      around = null;
      return;
    }
    if (around !== null) return;
    around = new AbortController();
    const on = { capture: true, passive: true, signal: around.signal };
    globalThis.addEventListener("scroll", refresh, on);
    globalThis.addEventListener("resize", refresh, on);
    const outside = (type: string, act: (at: Element) => void) =>
      document.addEventListener(
        type,
        ({ target }) => {
          if (target instanceof Element && !root.contains(target)) act(target);
        },
        on,
      );
    outside("pointerdown", (at) => {
      if (at.closest("[data-slot=chart]") !== null) heard("chart");
    });
    outside("pointercancel", () => heard("scroll"));
    outside("pointerup", () => heard("ended"));
    outside(CLAIMED, () => heard("ended"));
  };
  signal.addEventListener("abort", () => around?.abort());

  const pick = (picked: Hover | null) =>
    aimAt(picked === null ? null : { by: "pin", at: picked.at, values: picked.values });
  const on = { signal };
  root.addEventListener(
    "pointerdown",
    (event) => {
      if (!drawing(event) || !event.isPrimary) return;
      aside = false;
      const { pointerId: id, clientX: x, clientY: y, timeStamp: since } = event;
      press = { id, x, y, since, before: aim, claimed: false };
      aimAt({ by: "finger", x, y });
    },
    on,
  );
  root.addEventListener(
    "pointermove",
    (event) => {
      const { clientX: x, clientY: y } = event;
      if (!drawing(event)) aimAt({ by: "mouse", x, y });
      else if (press?.id === event.pointerId) aimAt({ by: "finger", x, y });
    },
    on,
  );
  root.addEventListener(
    "pointerup",
    (event) => {
      if (press?.id !== event.pointerId) return;
      press = null;
      pick(aimAt({ by: "finger", x: event.clientX, y: event.clientY }));
    },
    on,
  );
  // The browser took the press to scroll the page, so this puts back what it interrupted. A press
  // the chart had claimed ends where it was instead.
  root.addEventListener(
    "pointercancel",
    (event) => {
      const ended = press;
      if (ended?.id !== event.pointerId) return;
      press = null;
      if (ended.claimed) pick(refresh());
      else aimAt(ended.before);
    },
    on,
  );
  root.addEventListener(
    "pointerleave",
    (event) => {
      if (!drawing(event)) aimAt(null);
    },
    on,
  );
  // Left to itself the browser takes any drag that strays from the horizontal, and no finger draws
  // a straight line.
  root.addEventListener(
    "touchmove",
    (event) => {
      const [finger, second] = event.touches;
      if (press === null || finger === undefined || second !== undefined) return;
      if (!press.claimed && claims(press, finger.clientX, finger.clientY, event.timeStamp)) {
        press.claimed = true;
        root.dispatchEvent(new Event(CLAIMED, { bubbles: true }));
      }
      if (press.claimed && event.cancelable) event.preventDefault();
    },
    { passive: false, signal },
  );
  return {
    /** Reads the chart again if anything is aimed at it. */
    refresh: () => {
      if (aim !== null) refresh();
    },
  };
};

/** Draws a small area chart in `root` and moves it along as new samples come. */
export const drawChart = (root: HTMLElement, first: Chart) => {
  const ended = new AbortController();
  const still = globalThis.matchMedia(MOTION);
  const clock = new Clock();
  const { layer, draw } = drawingOf(root, first.lines);
  const glide = glideOf(layer, clock);
  const readout = readoutOf(root);
  let chart = first;
  let now: Geometry | null = null;
  let visible = true;
  let open: Hover | null = null;
  let ticking = 0;
  let refreshed = 0;

  /** Keeps an open readout in step with a live chart, which moves on between samples. */
  const tick = () => {
    cancelAnimationFrame(ticking);
    if (open !== null && now?.moving === true) ticking = requestAnimationFrame(onFrame);
  };
  const onFrame = (time: number) => {
    if (time - refreshed >= READOUT_MS) {
      refreshed = time;
      pointer.refresh();
    }
    tick();
  };

  const pointer = watchPointer(
    root,
    ended,
    (aim) => {
      if (now === null) return null;
      clock.advance(now, performance.now());
      return hoverOf(root, now, clock.edge(now), aim);
    },
    (hover) => {
      const changed = (open === null) !== (hover === null);
      open = hover;
      if (hover === null) readout.hide();
      else readout.show(hover, chart.max, chart.stamp);
      if (changed) tick();
    },
  );

  const fitted = ceilingFor();
  const update = (given: Chart) => {
    const next = given.fits ? { ...given, max: Math.max(given.max, fitted(given)) } : given;
    chart = next;
    const geometry = geometryOf(next, still.matches);
    const before = now;
    draw(geometry);
    now = geometry;
    if (before !== null && sameClockGeometry(before, geometry)) return pointer.refresh();
    const time = performance.now();
    if (before !== null) clock.advance(before, time);
    clock.sample(geometry.moving, geometry.end);
    const rescaled = before !== null && geometry.max !== before.max && geometry.moving;
    if (rescaled) clock.rescale(before.max, time);
    glide.sync(geometry, visible, time, rescaled);
    if (before?.moving !== geometry.moving) tick();
    if (!geometry.moving) pointer.refresh();
  };

  const seen = new IntersectionObserver(([entry]) => {
    const isSeen = entry?.isIntersecting ?? true;
    if (isSeen === visible) return;
    visible = isSeen;
    if (now === null || !now.moving) return;
    if (!isSeen) return glide.stop();
    clock.jump();
    glide.sync(now, visible, performance.now(), true);
  });
  seen.observe(root);
  still.addEventListener("change", () => update(chart), { signal: ended.signal });
  update(first);

  return {
    update,
    stop: () => {
      ended.abort();
      cancelAnimationFrame(ticking);
      seen.disconnect();
      glide.stop();
      readout.hide();
      layer.remove();
    },
  };
};
