import type { Ids } from "@alloco/contract";
import * as Arr from "effect/Array";

export type Edge = readonly [unit: string, startsAfter: string];

/**
 * The loop that replacing `unitId`'s dependencies with `startsAfter` would close, starting and ending
 * at `unitId`, or `undefined` when there is none.
 */
export const wouldCreateCycle = (
  edges: ReadonlyArray<Edge>,
  unitId: string,
  startsAfter: ReadonlyArray<string>,
): ReadonlyArray<string> | undefined => {
  const seen = new Set<string>();
  const pathBack = (from: string): ReadonlyArray<string> | undefined => {
    if (from === unitId) return [from];
    if (seen.has(from)) return undefined;
    seen.add(from);
    return firstPath(
      from,
      edges.flatMap(([unit, after]) => (unit === from ? [after] : [])),
    );
  };
  const firstPath = (from: string, nexts: ReadonlyArray<string>) => {
    for (const next of nexts) {
      const back = pathBack(next);
      if (back !== undefined) return [from, ...back];
    }
    return undefined;
  };
  return firstPath(unitId, startsAfter);
};

/** Topologically groups `units` into startup rounds respecting `Starts after` dependencies. */
export const startRounds = (
  units: ReadonlyArray<Ids.UnitId>,
  all: ReadonlyArray<Edge>,
): ReadonlyArray<ReadonlyArray<Ids.UnitId>> => {
  const inGroup = new Set<string>(units);
  const within = Arr.filter(all, ([unit, after]) => inGroup.has(unit) && inGroup.has(after));
  const rounds: Array<ReadonlyArray<Ids.UnitId>> = [];
  let left = Arr.dedupe(units);
  while (left.length > 0) {
    const pending = new Set<string>(left);
    const ready = Arr.filter(
      left,
      (unit) => !Arr.some(within, ([waiting, after]) => waiting === unit && pending.has(after)),
    );
    // Break any cycle defensively so a corrupted graph never stalls startup.
    const round = ready.length === 0 ? left : ready;
    rounds.push(round);
    const started = new Set<string>(round);
    left = Arr.filter(left, (unit) => !started.has(unit));
  }
  return rounds;
};
