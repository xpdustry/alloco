import { Bytes } from "@alloco/contract";

interface Point {
  readonly at: number;
  readonly value: number | null;
}

/** The largest value measured at or after `from`, or 0. */
export const peakOf = (from: number, ...columns: ReadonlyArray<ReadonlyArray<Point>>) => {
  let peak = 0;
  for (const column of columns)
    for (const point of column)
      if (point.at >= from && point.value !== null) peak = Math.max(peak, point.value);
  return peak;
};

const LADDER = [Bytes.KiB, Bytes.MiB, Bytes.GiB, Bytes.TiB].flatMap((unit) =>
  [1, 2, 5, 10, 20, 50, 100, 200, 500].map((step) => step * unit),
);

const stepAbove = (value: number) => LADDER.find((step) => step >= value) ?? value;

/** Room left above the peak, so the line never runs along the top edge. */
const HEADROOM = 1.2;

/** A rate chart's ceiling: the first 1-2-5 step (1 KiB/s at least) with room above the peak. */
const ceilingOf = (peak: number) => stepAbove(peak * HEADROOM);

/** Dropping takes more room than rising, so a value near a step does not flap the scale. */
const DROP_HEADROOM = 1 / 0.6;

/**
 * Rises at once to fit `peak`; drops only to a step `recent` (the peak over the last few seconds
 * too) stays under 60 % of.
 */
export const nextCeiling = (held: number | null, peak: number, recent: number) => {
  const fit = ceilingOf(peak);
  if (held === null || fit >= held) return fit;
  return Math.min(held, stepAbove(recent * DROP_HEADROOM));
};
