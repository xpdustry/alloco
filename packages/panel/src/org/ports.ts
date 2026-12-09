import type { Schemas } from "../api/client.ts";
import { answered, type Failure, type RemoteData } from "../api/remote.ts";

type PortRange = Pick<Schemas["PortRange"], "fromPort" | "toPort">;

export const MAX_PORT = 65_535;

export const portOf = (value: string) => {
  const port = Number(value);
  return value.trim() !== "" && Number.isInteger(port) && port >= 1 && port <= MAX_PORT
    ? port
    : null;
};

/** The one wording for a port number outside 1 to 65535, whatever field holds it. */
export const outOfBounds = (what: string) => `${what} must be between 1 and ${MAX_PORT}.`;

const blank = (typed: string) => typed.trim() === "";

/** A typed range: an empty end port means the single port typed as the start. */
export const typedRange = (from: string, to: string): PortRange | null => {
  const fromPort = portOf(from);
  const toPort = blank(to) ? fromPort : portOf(to);
  return fromPort === null || toPort === null || fromPort > toPort ? null : { fromPort, toPort };
};

/** What keeps a typed range from being one; `null` while it is one, or still entirely empty. */
export const rangeProblem = (from: string, to: string): string | null => {
  if ([from, to].some((typed) => !blank(typed) && portOf(typed) === null)) {
    return outOfBounds("Ports");
  }
  if (blank(from)) return blank(to) ? null : "Enter a start port.";
  return typedRange(from, to) === null
    ? "End port must be greater than or equal to start port."
    : null;
};

export const rangeWords = (range: PortRange) =>
  range.fromPort === range.toPort
    ? `port ${range.fromPort}`
    : `ports ${range.fromPort} to ${range.toPort}`;

export const rangeLabel = (range: PortRange) =>
  range.fromPort === range.toPort ? String(range.fromPort) : `${range.fromPort}–${range.toPort}`;

export const sizeOf = (range: PortRange) => range.toPort - range.fromPort + 1;

export const usedIn = (range: PortRange, ports: ReadonlyArray<number>) =>
  new Set(ports.filter((port) => port >= range.fromPort && port <= range.toPort)).size;

export const rangesOf = <R extends PortRange>(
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

export const boundOf = (count: number, complete: boolean) => `${complete ? "" : "≥ "}${count}`;

export const readsOf = (
  reads: ReadonlyArray<RemoteData<unknown>>,
): { readonly complete: boolean; readonly failure: Failure | null } => {
  const failures = reads.flatMap((read) => (read.state === "failed" ? [read] : []));
  return {
    complete: reads.every(answered),
    failure:
      failures[0] === undefined
        ? null
        : {
            error: failures[0].error,
            retry: () => {
              for (const failure of failures) failure.retry();
            },
          },
  };
};
