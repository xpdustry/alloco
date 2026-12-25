import type { Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Order from "effect/Order";
import * as Result from "effect/Result";

import type * as Deps from "#catalog/StartDependencyGraph.ts";

/** Topologically groups `units` into startup rounds respecting `Starts after` dependencies. */
export const startRounds = (
  units: ReadonlyArray<Ids.UnitId>,
  all: ReadonlyArray<Deps.Edge>,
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

/** How many units start after `unit`, directly or through others. */
const dependentsOf = (unit: Ids.UnitId, all: ReadonlyArray<Deps.Edge>) => {
  const found = new Set<string>();
  let frontier: ReadonlyArray<string> = [unit];
  while (frontier.length > 0) {
    const next = Arr.filterMap(all, ([waiting, after]) =>
      frontier.includes(after) && waiting !== unit && !found.has(waiting)
        ? Result.succeed(waiting)
        : Result.failVoid,
    );
    for (const waiting of next) found.add(waiting);
    frontier = Arr.dedupe(next);
  }
  return found.size;
};

interface Queued {
  readonly unitId: Ids.UnitId;
  readonly name: string;
}

/**
 * The queued automatic starts in the order they get a start slot: the units most others start
 * after first, then by name.
 */
export const startQueue = (
  queued: ReadonlyArray<Queued>,
  all: ReadonlyArray<Deps.Edge>,
): ReadonlyArray<Ids.UnitId> => {
  const ranked = Arr.map(queued, (unit) => ({ ...unit, rank: -dependentsOf(unit.unitId, all) }));
  type Ranked = (typeof ranked)[number];
  const order = Order.combineAll<Ranked>([
    Order.mapInput(Order.Number, (unit) => unit.rank),
    Order.mapInput(Order.String, (unit) => unit.name),
    Order.mapInput(Order.String, (unit) => unit.unitId),
  ]);
  return Arr.map(Arr.sort(ranked, order), (unit) => unit.unitId);
};
