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

export const typedRange = (from: string, to: string): PortSpan | null => {
  const fromPort = portOf(from);
  const toPort = blank(to) ? fromPort : portOf(to);
  return fromPort === null || toPort === null || fromPort > toPort ? null : { fromPort, toPort };
};

export const rangeProblem = (from: string, to: string): string | null => {
  if ([from, to].some((typed) => !blank(typed) && portOf(typed) === null)) {
    return `Ports must be between 1 and ${MAX_PORT}.`;
  }
  if (blank(from)) return blank(to) ? null : "Enter a start port.";
  return typedRange(from, to) === null
    ? "End port must be greater than or equal to start port."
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
