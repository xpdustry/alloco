/**
 * Logical core sets as Linux and Docker spell them (`0-3,6`, the `cpuset` list format), shared by
 * the server, the CLI and the panel.
 */

/** The highest core index a pin may name. */
export const MAX_CORE_INDEX = 4095;
/** The most cores one server may be pinned to. */
export const MAX_PINS = 256;

/** `indices` sorted ascending without repeats. */
export const normalize = (indices: Iterable<number>): ReadonlyArray<number> =>
  [...new Set(indices)].sort((a, b) => a - b);

/** `[0, 1, 2, 3, 6]` as `0-3,6`, as the kernel writes a cpulist. */
export const format = (indices: Iterable<number>): string => {
  const sorted = normalize(indices);
  const parts: Array<string> = [];
  let start = 0;
  while (start < sorted.length) {
    let end = start;
    while (end + 1 < sorted.length && sorted[end + 1] === (sorted[end] ?? 0) + 1) end++;
    const first = sorted[start] ?? 0;
    const last = sorted[end] ?? 0;
    parts.push(first === last ? String(first) : `${first}-${last}`);
    start = end + 1;
  }
  return parts.join(",");
};

export type Parsed =
  | { readonly ok: true; readonly cores: ReadonlyArray<number> }
  | { readonly ok: false; readonly reason: string };

const INDEX = /^\d{1,4}$/u;

const indexOf = (text: string) => (INDEX.test(text) ? Number(text) : undefined);

/** Reads `0,1,4-7` (spaces allowed around parts) into sorted, distinct core indices. */
export const parse = (text: string): Parsed => {
  const cores: Array<number> = [];
  const parts = text.split(",").map((part) => part.trim());
  if (parts.every((part) => part === "")) return { ok: false, reason: "names no core" };
  for (const part of parts) {
    const [from = "", to, extra] = part.split("-").map((bound) => bound.trim());
    const first = indexOf(from);
    const last = to === undefined ? first : indexOf(to);
    if (first === undefined || last === undefined || extra !== undefined) {
      return { ok: false, reason: `"${part}" is not a core index or a range like 4-7` };
    }
    if (last < first) return { ok: false, reason: `"${part}" runs backwards` };
    if (last > MAX_CORE_INDEX) {
      return { ok: false, reason: `core ${last} is above the highest index, ${MAX_CORE_INDEX}` };
    }
    for (let core = first; core <= last; core++) cores.push(core);
  }
  const distinct = normalize(cores);
  return distinct.length > MAX_PINS
    ? { ok: false, reason: `names ${distinct.length} cores; at most ${MAX_PINS} may be pinned` }
    : { ok: true, cores: distinct };
};
