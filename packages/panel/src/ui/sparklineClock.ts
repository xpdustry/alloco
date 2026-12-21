/**
 * A live sparkline's clock: where its right edge is and the ceiling its paths are drawn at, frame
 * by frame. It trails the newest sample, waits there when samples stop, and catches up at most a
 * few times real speed when they resume.
 */

/** At most this many times real speed while the clock catches up to where it should be. */
const CATCH_UP = 4;
/** How long, roughly, a catch-up takes before the clock runs at real speed again. */
const CATCH_UP_MS = 1000;
/** How long the y axis takes to settle on a new ceiling. */
const RESCALE_MS = 300;

/** What the clock needs of a chart: its time span, where its newest sample is, its ceiling. */
export interface Geometry {
  readonly moving: boolean;
  readonly end: number;
  readonly origin: number;
  readonly span: number;
  readonly windowMs: number;
  readonly lagMs: number;
  readonly max: number;
}

const ease = (progress: number) => 1 - (1 - Math.min(Math.max(progress, 0), 1)) ** 3;

export class Clock {
  /** Smallest gap seen between a sample's own time and when it arrived: skew and stream delay. */
  private skew: number | null = null;
  /** The time drawn at the right edge, or `null` to jump straight to where the clock is. */
  private shown: number | null = null;
  private movedAt: number | null = null;
  /** The ceiling the drawn paths are scaled from while a new one settles. */
  private scaleFrom = 0;
  private scaleAt = Number.NEGATIVE_INFINITY;

  /** This browser's clock, in epoch milliseconds. */
  private readonly wall: () => number;

  constructor(wall: () => number = Date.now) {
    this.wall = wall;
  }

  /** Notes when the newest sample arrived, or forgets the clock when the chart stops moving. */
  sample(moving: boolean, end: number) {
    const seen = this.wall() - end;
    this.skew = moving ? Math.min(this.skew ?? seen, seen) : null;
  }

  /** Starts settling from the ceiling shown now towards a new one. */
  rescale(from: number, time: number) {
    this.scaleFrom = this.ceilingAt(from, time);
    this.scaleAt = time;
  }

  /** Next frame jumps straight to where the clock is: nothing was watching it move. */
  jump() {
    this.shown = null;
  }

  /** The time at the right edge: where the clock is, never past the newest sample. */
  edge(now: Geometry) {
    return this.shown ?? now.end;
  }

  /** Moves the clock to `time` (a frame time), catching up quickly but smoothly when behind. */
  advance(now: Geometry, time: number) {
    if (!now.moving || this.skew === null) {
      this.shown = null;
      return;
    }
    const target = Math.min(this.wall() - this.skew - now.lagMs, now.end);
    const shown = this.shown;
    const behind = shown === null ? Number.POSITIVE_INFINITY : target - shown;
    if (shown === null || behind < 0 || behind > now.windowMs) this.shown = target;
    else {
      // Frame times can trail the `performance.now()` a commit placed with by a fraction of a ms.
      const elapsed = this.movedAt === null ? 0 : Math.max(0, time - this.movedAt);
      this.shown = Math.min(target, shown + elapsed * Math.min(CATCH_UP, 1 + behind / CATCH_UP_MS));
    }
    this.movedAt = time;
  }

  /** Whether the y axis is currently easing toward a new ceiling. */
  rescaling(time: number) {
    return time - this.scaleAt < RESCALE_MS;
  }

  private ceilingAt(to: number, time: number) {
    const progress = (time - this.scaleAt) / RESCALE_MS;
    return progress >= 1 ? to : this.scaleFrom + (to - this.scaleFrom) * ease(progress);
  }

  transform(now: Geometry, time: number) {
    const x = -((this.edge(now) - now.windowMs - now.origin) / now.span) * 100;
    const shownMax = now.moving ? this.ceilingAt(now.max, time) : now.max;
    const scale =
      shownMax === now.max || shownMax <= 0 ? "" : ` scaleY(${(now.max / shownMax).toFixed(4)})`;
    return `translate3d(${x.toFixed(4)}%,0,0)${scale}`;
  }
}
