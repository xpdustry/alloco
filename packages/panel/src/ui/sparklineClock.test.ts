import { describe, expect, it } from "vitest";

import { Clock, type Geometry } from "./sparklineClock.ts";

const LAG = 2000;
const at = (end: number, moving = true): Geometry => ({
  moving,
  end,
  origin: end - 80_000,
  span: 80_000,
  windowMs: 60_000,
  lagMs: LAG,
  max: 10,
});

/** A clock whose wall time and frame time move together, starting at 1 000 000 ms. */
const harness = () => {
  let wall = 1_000_000;
  const clock = new Clock(() => wall);
  let frame = 0;
  return {
    clock,
    /** Moves both clocks on by `ms` and draws a frame. */
    step(now: Geometry, ms: number) {
      wall += ms;
      frame += ms;
      clock.advance(now, frame);
      return clock.edge(now);
    },
    get wall() {
      return wall;
    },
  };
};

describe("a live sparkline clock", () => {
  it("trails the newest sample by the lag and never runs past it when samples stop", () => {
    const h = harness();
    const now = at(h.wall);
    h.clock.sample(true, now.end);
    expect(h.step(now, 0)).toBe(now.end - LAG);
    for (let index = 0; index < 100; index += 1) h.step(now, 33);
    expect(h.clock.edge(now)).toBe(now.end);
  });

  it("catches up at most four times real speed, then runs at real speed", () => {
    const h = harness();
    let now = at(h.wall);
    h.clock.sample(true, now.end);
    h.step(now, 0);
    // Samples stall for 10 s, then one arrives: the clock is ~10 s behind where it should be.
    for (let index = 0; index < 300; index += 1) h.step(now, 33);
    now = at(h.wall);
    h.clock.sample(true, now.end);
    let previous = h.clock.edge(now);
    const speeds: Array<number> = [];
    for (let index = 1; index <= 300; index += 1) {
      const edge = h.step(now, 30);
      speeds.push((edge - previous) / 30);
      previous = edge;
      // Samples keep arriving every 1.8 s, within the lag.
      if (index % 60 === 0) {
        now = at(h.wall);
        h.clock.sample(true, now.end);
      }
    }
    expect(Math.max(...speeds)).toBeLessThanOrEqual(4);
    expect(speeds[0]).toBeGreaterThan(1);
    expect(speeds.at(-1)).toBeCloseTo(1, 1);
  });

  it("never steps backwards, even when a frame time trails the last placement", () => {
    let wall = 1_000_000;
    const clock = new Clock(() => wall);
    const now = at(wall + 60_000);
    clock.sample(true, wall);
    clock.advance(now, 1000);
    let previous = clock.edge(now);
    for (const [ms, frame] of [
      [30, 1030],
      [0.4, 1029.6],
      [30, 1060],
      [0, 1059.5],
    ] as const) {
      wall += ms;
      clock.advance(now, frame);
      const edge = clock.edge(now);
      expect(edge).toBeGreaterThanOrEqual(previous);
      previous = edge;
    }
  });

  it("jumps straight to the newest sample when motion is reduced or the chart is not live", () => {
    const h = harness();
    const now = at(h.wall);
    h.clock.sample(true, now.end);
    h.step(now, 0);
    const still = at(now.end + 4000, false);
    h.clock.sample(false, still.end);
    expect(h.step(still, 30)).toBe(still.end);
    expect(h.clock.transform(still, 0)).toBe("translate3d(-25.0000%,0,0)");
  });

  it("plans a steady glide, stops at the newest sample, and stays seamless across catch-up", () => {
    const h = harness();
    let now = at(h.wall);
    h.clock.sample(true, now.end);
    h.step(now, 0);

    const steady = h.clock.glide(now, 0);
    expect(steady.durationMs).toBe(LAG);
    expect(steady.catchUp).toBeNull();
    expect(steady.toX).toBeCloseTo(-25, 4);

    // Samples stall past the lag: the clock reaches the newest sample and stops gliding.
    expect(h.step(now, 3500)).toBe(now.end);
    expect(h.clock.glide(now, 3500).durationMs).toBe(0);

    // A fresh sample arrives 1500 ms after the stall: glide catches up, then runs at 1x.
    now = at(h.wall);
    h.clock.sample(true, now.end);
    h.step(now, 0);
    const catchUp = h.clock.glide(now, 3500);
    expect(catchUp.catchUp).not.toBeNull();
    expect(catchUp.durationMs).toBeCloseTo(2000, 1);

    // Mid-catch-up advance tracks the exact compositor edge (2.5x over 500 ms = 1250 ms).
    expect(h.step(now, 500)).toBeCloseTo(now.end - 3500 + 1250, 1);
  });

  it("plans a y-axis rescale matching ceilingAt only while settling", () => {
    const h = harness();
    const first = at(h.wall);
    const higher: Geometry = { ...first, max: 20 };
    h.clock.rescale(first.max, 100);
    const plan = h.clock.rescalePlan(higher, 100);
    expect(plan).not.toBeNull();
    expect(plan?.durationMs).toBe(300);
    expect(plan?.scales[0]).toBeCloseTo(2, 4);
    // At t = 0.5, ceiling = 10 + 10 * (1 - 0.5^3) = 18.75 -> scaleY = 20 / 18.75.
    expect(plan?.scales[4]).toBeCloseTo(20 / 18.75, 4);
    expect(plan?.scales.at(-1)).toBe(1);
    expect(h.clock.rescalePlan(higher, 400)).toBeNull();
  });
});
