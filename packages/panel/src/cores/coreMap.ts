import { CpuSet } from "@alloco/contract/pure";

import type { Schemas } from "../api/client.ts";

export type NodeCores = Schemas["NodeCores"];
export type Pinner = Schemas["CorePinner"];
type Named = Extract<Pinner, { readonly kind: "unit" }>;

/** Above this many cores a cell drops its number; every eighth keeps one to read the grid by. */
const CONDENSED_ABOVE = 64;

export const condensed = (count: number) => count > CONDENSED_ABOVE;

/** Whether `core`'s cell shows its number. */
export const labelled = (count: number, core: number) => !condensed(count) || core % 8 === 0;

/**
 * The cores as the grid draws them: one group per physical core, its SMT siblings side by side,
 * ordered by its lowest core. Without sibling groups each core stands alone. `cores` are the IDs
 * the node offers, which may skip (`0-1,3`).
 */
export const groupsOf = (
  cores: ReadonlyArray<number>,
  siblings: ReadonlyArray<ReadonlyArray<number>> | undefined,
): ReadonlyArray<ReadonlyArray<number>> => {
  const offered = new Set(cores);
  const placed = new Set<number>();
  const groups: Array<ReadonlyArray<number>> = [];
  for (const group of siblings ?? []) {
    const inside = CpuSet.normalize(group.filter((core) => offered.has(core) && !placed.has(core)));
    for (const core of inside) placed.add(core);
    if (inside.length > 0) groups.push(inside);
  }
  for (const core of cores) if (!placed.has(core)) groups.push([core]);
  return groups.sort((a, b) => (a[0] ?? 0) - (b[0] ?? 0));
};

/** How many logical cores a grid row holds, so rows line up by sixteens whatever the width. */
export const ROW_CORES = 16;

/** `groups` cut into rows of at most `size` logical cores; a physical core never splits. */
export const rowsOf = (
  groups: ReadonlyArray<ReadonlyArray<number>>,
  size: number = ROW_CORES,
): ReadonlyArray<ReadonlyArray<ReadonlyArray<number>>> => {
  const rows: Array<Array<ReadonlyArray<number>>> = [];
  let row: Array<ReadonlyArray<number>> = [];
  let held = 0;
  for (const group of groups) {
    if (held > 0 && held + group.length > size) {
      rows.push(row);
      row = [];
      held = 0;
    }
    row.push(group);
    held += group.length;
  }
  if (row.length > 0) rows.push(row);
  return rows;
};

/** The core IDs the map offers, ascending. */
export const idsOf = (map: NodeCores) => map.cores.map((use) => use.core);

/** `pins` without the cores the node no longer offers. */
export const offeredPins = (map: NodeCores, pins: ReadonlyArray<number>) => {
  const offered = new Set(idsOf(map));
  return pins.filter((core) => offered.has(core));
};

/** What `core` holds, by its ID. */
export const coreUse = (map: NodeCores | undefined, core: number) =>
  map?.cores.find((use) => use.core === core);

/** Chart inks first, then the other theme tones; past them, colours repeat. */
const INKS = [
  "var(--chart-1)",
  "var(--chart-2)",
  "var(--chart-3)",
  "var(--chart-5)",
  "var(--chart-4)",
  "var(--tone-database)",
  "var(--attention)",
  "var(--tone-service)",
] as const;

export interface Legend {
  readonly unit: Named;
  readonly ink: string;
  readonly cores: ReadonlyArray<number>;
}

/** One entry per visible server, in the order its first core comes, each with its ink. */
export const legendOf = (map: NodeCores): ReadonlyArray<Legend> => {
  const found = new Map<string, { unit: Named; cores: Array<number> }>();
  for (const use of map.cores) {
    for (const pinner of use.pinned) {
      if (pinner.kind !== "unit") continue;
      const entry = found.get(pinner.unitId) ?? { unit: pinner, cores: [] };
      entry.cores.push(use.core);
      found.set(pinner.unitId, entry);
    }
  }
  return [...found.values()].map((entry, at) => ({
    unit: entry.unit,
    ink: INKS[at % INKS.length] ?? INKS[0],
    cores: entry.cores,
  }));
};

export interface Tally {
  readonly pinned: number;
  readonly free: number;
  readonly shared: number;
  readonly oversubscribed: ReadonlyArray<number>;
  readonly hidden: boolean;
}

export const tallyOf = (map: NodeCores): Tally => {
  const pinned = map.cores.filter((use) => use.pinned.length > 0).length;
  return {
    pinned,
    free: map.cores.length - pinned,
    shared: map.cores.filter((use) => use.pinned.length > 1).length,
    oversubscribed: map.cores.filter((use) => use.oversubscribed).map((use) => use.core),
    hidden: map.cores.some((use) => use.pinned.some((pinner) => pinner.kind === "hidden")),
  };
};

export const pinnerName = (pinner: Pinner) =>
  pinner.kind === "unit" ? `${pinner.projectName}/${pinner.name}` : "another organisation's server";

/** What a core holds, in a sentence: for a tooltip and a cell's accessible name. */
export const describeCore = (use: Schemas["CoreUse"]) => {
  if (use.pinned.length === 0) return `Core ${use.core}: free`;
  const names = use.pinned.map(
    (pinner) => `${pinnerName(pinner)}${pinner.running ? "" : " (stopped)"}`,
  );
  const warning = use.oversubscribed ? ", oversubscribed" : "";
  return `Core ${use.core}${warning}: ${names.join(", ")}`;
};

/** The other servers pinned to `core`, leaving out `self`. */
export const othersOn = (map: NodeCores | undefined, core: number, self: string) =>
  (coreUse(map, core)?.pinned ?? []).filter(
    (pinner) => pinner.kind === "hidden" || pinner.unitId !== self,
  );

export const togglePin = (pins: ReadonlyArray<number>, core: number) =>
  pins.includes(core) ? pins.filter((each) => each !== core) : CpuSet.normalize([...pins, core]);

/** Why `pins` cannot hold `cpuMillis`, or `null` when they can (no pins can hold anything). */
export const pinsProblem = (pins: ReadonlyArray<number>, cpuMillis: number) => {
  if (pins.length === 0 || cpuMillis <= pins.length * 1000) return null;
  const needed = Math.ceil(cpuMillis / 1000);
  return `A CPU limit of ${cpuMillis / 1000} cores needs at least ${needed} pinned cores. Pin ${needed - pins.length} more or lower the limit.`;
};

export const pinsText = (pins: ReadonlyArray<number> | null) =>
  pins === null ? "Any core" : CpuSet.format(pins).replaceAll(",", ", ");
