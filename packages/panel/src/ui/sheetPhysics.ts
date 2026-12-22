/* A phone sheet's physics: where a drag puts it, how fast it was let go, whether it stays or goes,
   and how long that takes. Ported from an existing in-house sheet implementation. */

const MAX_OVERDRAG = 48;
const VELOCITY_WINDOW_MS = 100;
const VELOCITY_THRESHOLD = 0.4;
const FLICK_MIN_PX = 16;
const DISTANCE_RATIO = 0.25;
const MAX_DISTANCE_THRESHOLD = 140;

export interface Sample {
  readonly y: number;
  readonly t: number;
}

/** Rubber-band resistance when pulling past the open position (`rawY < 0`). */
export const damp = (rawY: number): number => {
  if (rawY >= 0) return rawY;
  const pull = -rawY;
  return -((pull * MAX_OVERDRAG) / (pull + MAX_OVERDRAG * 4));
};

/** The sheet's offset below open, bounded at its height (`span`) and damped above open (`0`). */
export const clampOffset = (rawY: number, span: number): number =>
  rawY < 0 ? damp(rawY) : Math.min(rawY, span);

/** Only a non-keyboard click from a gesture that just ended may be dropped. */
export const shouldSuppressClick = (armed: boolean, detail: number): boolean =>
  armed && detail !== 0;

/** Keeps the recent move samples needed to estimate release velocity. */
export const recordSample = (samples: Array<Sample>, y: number, t: number): void => {
  const prev = samples.at(-1);
  if (prev !== undefined && prev.y === y && prev.t === t) return;
  samples.push({ y, t });
  while (samples.length > 2 && t - (samples[0]?.t ?? t) > VELOCITY_WINDOW_MS) samples.shift();
};

/** The last sample and the oldest one still inside the window (or the one before the last). */
const releaseWindow = (samples: ReadonlyArray<Sample>) => {
  const last = samples.at(-1);
  const before = samples.at(-2);
  if (last === undefined || before === undefined) return null;
  const first =
    samples.find((sample) => sample !== last && last.t - sample.t <= VELOCITY_WINDOW_MS) ?? before;
  return { first, last };
};

/** Release velocity in px/ms (positive downward), or 0 after a pause. */
export const releaseVelocity = (samples: ReadonlyArray<Sample>, endTime: number): number => {
  const window = releaseWindow(samples);
  if (window === null || endTime - window.last.t > VELOCITY_WINDOW_MS) return 0;
  const dt = window.last.t - window.first.t;
  return dt > 0 ? (window.last.y - window.first.y) / dt : 0;
};

/** How far the finger went over the same window, downward positive: a flick's own reach, not the whole drag's. */
export const releaseTravel = (samples: ReadonlyArray<Sample>): number => {
  const window = releaseWindow(samples);
  return window === null ? 0 : window.last.y - window.first.y;
};

/** Whether a released sheet goes: a quick flick overrides how far it was pulled. */
export const shouldDismiss = (input: {
  readonly offset: number;
  readonly span: number;
  readonly velocity: number;
  /** How far the finger went as it was let go (`releaseTravel`), downward positive. */
  readonly travel: number;
}): boolean => {
  if (input.span <= 0) return false;
  if (input.velocity >= VELOCITY_THRESHOLD && input.travel >= FLICK_MIN_PX) return true;
  if (input.velocity <= -VELOCITY_THRESHOLD && -input.travel >= FLICK_MIN_PX) return false;
  return input.offset >= Math.min(input.span * DISTANCE_RATIO, MAX_DISTANCE_THRESHOLD);
};

/** Settle length in ms, scaled by the distance left and the release velocity. */
export const settleDuration = (
  currentY: number,
  targetY: number,
  velocity: number,
  span: number,
  reducedMotion: boolean,
): number => {
  if (reducedMotion) return 0;
  const distance = Math.abs(targetY - currentY);
  if (distance < 0.5) return 0;
  const speed = Math.abs(velocity);
  if ((targetY - currentY) * velocity > 0 && speed > 0.3)
    return Math.round(Math.min(380, Math.max(160, (distance / speed) * 1.8)));
  const fraction = span > 0 ? Math.min(1, distance / span) : 1;
  return Math.round(180 + fraction * 200);
};
