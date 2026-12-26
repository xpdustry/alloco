import type { Access } from "@alloco/contract";
import * as Str from "effect/String";

export type PortSpan = Pick<Access.PortRange, "fromPort" | "toPort">;

export const MAX_PORT = 65_535;

export const portOf = (value: string) => {
  const port = Number(value);
  return Str.isNonEmpty(value.trim()) && Number.isInteger(port) && port >= 1 && port <= MAX_PORT
    ? port
    : null;
};

const blank = (typed: string) => Str.isEmpty(typed.trim());

export const countOf = (value: string) => {
  const count = Number(value);
  return Str.isNonEmpty(value.trim()) && Number.isInteger(count) && count >= 1 ? count : null;
};

export const numberOf = (value: string) => {
  const number = Number(value);
  return Str.isNonEmpty(value.trim()) && Number.isFinite(number) ? number : null;
};

export const sizedSpan = (start: string, size: string): PortSpan | null => {
  const fromPort = portOf(start);
  const count = countOf(size);
  if (fromPort === null || count === null || fromPort + count - 1 > MAX_PORT) return null;
  return { fromPort, toPort: fromPort + count - 1 };
};

export const roomToMax = (fromPort: number) => MAX_PORT - fromPort + 1;

export const sizeProblem = (start: string, size: string): string | null => {
  if (blank(start)) return "Enter a start port.";
  const fromPort = portOf(start);
  if (fromPort === null) return `Start port must be between 1 and ${MAX_PORT}.`;
  if (blank(size)) return "Enter how many ports.";
  const count = countOf(size);
  if (count === null) return "Enter a whole number of ports, 1 or more.";
  return fromPort + count - 1 > MAX_PORT
    ? `That ends at ${fromPort + count - 1}, past ${MAX_PORT}.`
    : null;
};

export const rangeWords = (range: PortSpan) =>
  range.fromPort === range.toPort
    ? `port ${range.fromPort}`
    : `ports ${range.fromPort} to ${range.toPort}`;

export const rangeLabel = (range: PortSpan) =>
  range.fromPort === range.toPort ? String(range.fromPort) : `${range.fromPort}–${range.toPort}`;

export const sizeOf = (range: PortSpan) => range.toPort - range.fromPort + 1;

export const usedIn = (range: PortSpan, ports: ReadonlyArray<number>) =>
  new Set(ports.filter((port) => port >= range.fromPort && port <= range.toPort)).size;

export const rangesOf = <R extends PortSpan>(
  ranges: ReadonlyArray<R>,
  ports: ReadonlyArray<number>,
) => {
  const sortedRanges = ranges.toSorted((a, b) => a.fromPort - b.fromPort);
  return {
    ranges: sortedRanges,
    total: sortedRanges.reduce((sum, range) => sum + sizeOf(range), 0),
    used: sortedRanges.reduce((sum, range) => sum + usedIn(range, ports), 0),
  };
};
