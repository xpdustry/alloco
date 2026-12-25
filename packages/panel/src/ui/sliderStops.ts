import * as Str from "effect/String";

export const parseAmount = (text: string) => {
  const amount = Number(text);
  return Str.isNonEmpty(text.trim()) && Number.isFinite(amount) && amount >= 0 ? amount : null;
};

export const shownAmount = (amount: number) => `${Number(amount.toFixed(6))}`;

export const positionOf = (stops: ReadonlyArray<number>, amount: number) => {
  const last = stops.length - 1;
  const [first] = stops;
  const top = stops[last];
  if (first === undefined || top === undefined || amount <= first) return 0;
  if (amount >= top) return last;
  const above = stops.findIndex((stop) => stop >= amount);
  const high = stops[above] ?? top;
  const low = stops[above - 1] ?? first;
  if (high === amount) return above;
  return above - 1 + (low > 0 ? Math.log(amount / low) / Math.log(high / low) : amount / high);
};

export const stopAfterKey = (key: string, stops: ReadonlyArray<number>, amount: number | null) => {
  switch (key) {
    case "Home":
      return stops[0];
    case "End":
      return stops.at(-1);
    case "ArrowLeft":
    case "ArrowDown":
    case "PageDown":
      return stops.findLast((stop) => stop < (amount ?? 0)) ?? stops[0];
    case "ArrowRight":
    case "ArrowUp":
    case "PageUp":
      return stops.find((stop) => amount === null || stop > amount) ?? stops.at(-1);
    default:
      return undefined;
  }
};

export const CPU_STOPS: ReadonlyArray<number> = [0.25, 0.5, 1, 2, 4, 8, 16, 32];
export const MEMORY_STOPS: ReadonlyArray<number> = [0.25, 0.5, 1, 2, 4, 8, 16, 32, 64];
export const PROCESS_STOPS: ReadonlyArray<number> = [32, 64, 128, 256, 512, 1024, 2048, 4096];
export const VOLUME_STOPS: ReadonlyArray<number> = [0.25, 0.5, 1, 2, 5, 10, 20, 50, 100, 250, 500];

const FEWEST_STOPS = 4;

export const stopsAround = (
  stops: ReadonlyArray<number>,
  ceiling: number | null,
  typed: string,
): ReadonlyArray<number> => {
  if (ceiling === null) return stops;
  const top = Math.max(ceiling, parseAmount(typed) ?? 0);
  const reach = stops.findIndex((stop) => stop >= top);
  const end = reach === -1 ? stops.length : reach + 1;
  return stops.slice(0, Math.min(stops.length, Math.max(FEWEST_STOPS, end)));
};

const LEAST_OVER = 0.06;

export interface Overrun {
  readonly free: number;
  readonly from: number;
  readonly to: number;
}

export const overrunOf = (
  stops: ReadonlyArray<number>,
  amount: number | null,
  available: number,
): Overrun => {
  const span = Math.max(1, stops.length - 1);
  const free = positionOf(stops, available) / span;
  if (amount === null || amount <= available) return { free, from: free, to: free };
  const from = Math.min(free, 1 - LEAST_OVER);
  return { free, from, to: Math.max(positionOf(stops, amount) / span, from + LEAST_OVER) };
};
