export const CPU_STOPS: ReadonlyArray<number> = [0.25, 0.5, 1, 2, 4, 8, 16, 32];
export const MEMORY_STOPS: ReadonlyArray<number> = [0.25, 0.5, 1, 2, 4, 8, 16, 32, 64];
/** One volume can be far smaller than an organisation's budget. */
export const VOLUME_STOPS: ReadonlyArray<number> = [0.25, 0.5, 1, 2, 5, 10, 20, 50, 100, 250, 500];
export const DISK_STOPS: ReadonlyArray<number> = [1, 2, 5, 10, 20, 50, 100, 250, 500];

/** Formats with up to six decimals to preserve exact millicore and MiB precision. */
export const shownAmount = (amount: number) => String(Number(amount.toFixed(6)));

export const parseAmount = (text: string) => {
  const amount = Number(text);
  return text.trim() !== "" && Number.isFinite(amount) && amount >= 0 ? amount : null;
};

export const positionOf = (stops: ReadonlyArray<number>, amount: number) => {
  const last = stops.length - 1;
  const first = stops[0];
  const top = stops[last];
  if (first === undefined || top === undefined || amount <= first) return 0;
  if (amount >= top) return last;
  const above = stops.findIndex((stop) => stop >= amount);
  const high = stops[above] ?? top;
  const low = stops[above - 1] ?? first;
  if (high === amount) return above;
  const share = low > 0 ? Math.log(amount / low) / Math.log(high / low) : amount / high;
  return above - 1 + share;
};

export const indexOf = (stops: ReadonlyArray<number>, amount: number) =>
  Math.round(positionOf(stops, amount));

const stopsUpTo = (stops: ReadonlyArray<number>, ceiling: number | null | undefined) => {
  if (ceiling === null || ceiling === undefined) return stops;
  const reach = stops.findIndex((stop) => stop >= ceiling);
  const end = reach === -1 ? stops.length : reach + 1;
  return stops.slice(0, Math.min(stops.length, Math.max(4, end)));
};

export const stopsAround = (stops: ReadonlyArray<number>, ceiling: number | null, typed: string) =>
  stopsUpTo(stops, ceiling === null ? null : Math.max(ceiling, parseAmount(typed) ?? 0));

export interface SliderView {
  readonly amount: number | null;
  readonly at: number;
  readonly free: number | null;
  readonly freeAmount: number | null;
  readonly over: boolean;
}

export const sliderView = (
  stops: ReadonlyArray<number>,
  typed: string,
  available: number | null | undefined,
): SliderView => {
  const amount = parseAmount(typed);
  const span = Math.max(1, stops.length - 1);
  const freeAmount = available === null || available === undefined ? null : Math.max(0, available);
  return {
    amount,
    at: amount === null ? 0 : positionOf(stops, amount) / span,
    free: freeAmount === null ? null : positionOf(stops, freeAmount) / span,
    freeAmount,
    over: freeAmount !== null && amount !== null && amount > freeAmount,
  };
};

const MIN_OVER_SHARE = 0.06;

/** The over-budget track segment, at least `MIN_OVER_SHARE` wide so any overshoot shows red. */
export const overSpan = (view: SliderView) => {
  if (!view.over || view.free === null) return null;
  const from = Math.min(view.free, 1 - MIN_OVER_SHARE);
  return { from, to: Math.max(view.at, from + MIN_OVER_SHARE) };
};
