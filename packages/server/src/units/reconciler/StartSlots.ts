/** Who has one of the node's start slots, who waits for one, and who goes first. */
import type { Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Order from "effect/Order";

import type * as Decisions from "./Decisions.ts";
import type { UnitView } from "./ReconcileRows.ts";

/** How long a free slot is kept for a unit that has not come to take it. */
export const KEPT_MS = 10_000;

type Until = Map<Ids.UnitId, number>;
type Ranks = ReadonlyMap<Ids.UnitId, Pick<UnitView, "name" | "dependents">>;

/** The units most others start after first, then by name. */
const orderBy = (ranks: Ranks) =>
  Order.combineAll<Ids.UnitId>([
    Order.mapInput(Order.Number, (unitId) => -(ranks.get(unitId)?.dependents ?? 0)),
    Order.mapInput(Order.String, (unitId) => ranks.get(unitId)?.name ?? ""),
    Order.String,
  ]);

export const make = () => {
  /**
   * The automatic starts under way, each counted until it is ready or its deadline passed: never
   * while alloco holds it paused.
   */
  const taken: Until = new Map();
  /** The units that want a slot, each until free ones are no longer kept for it. */
  const waiting: Until = new Map();

  /** Every unit wanted running may want a slot, until its own pass says. */
  const gather = (units: Iterable<Pick<UnitView, "unitId" | "wanted">>, now: number) => {
    for (const { unitId, wanted } of units) {
      if (wanted === "running") waiting.set(unitId, now + KEPT_MS);
    }
  };

  /** Whether the unit has a slot or may take one, and when to look again if not. */
  const look = (unitId: Ids.UnitId, ranks: Ranks, limit: number, now: number) => {
    for (const units of [taken, waiting]) {
      for (const [other, until] of units) if (until <= now) units.delete(other);
    }
    const free = limit - taken.size;
    const order = orderBy(ranks);
    const before = Arr.filter([...waiting.keys()], (other) => order(other, unitId) < 0);
    const slot = taken.has(unitId) || free > before.length;
    if (!slot && free > 0) {
      // Only for those whose turn it is: the others wait for them as this one does.
      for (const other of Arr.take(Arr.sort(before, order), free)) {
        waiting.set(other, Math.min(waiting.get(other) ?? 0, now + KEPT_MS));
      }
    }
    const times = free > 0 ? Arr.map(before, (other) => waiting.get(other) ?? now) : taken.values();
    const freeAt = Math.min(...times);
    return { slot, slotFreeAt: Number.isFinite(freeAt) ? freeAt : null };
  };

  /** Follows the unit's plan. `left`: it no longer waits, and took no slot. */
  const settle = (unitId: Ids.UnitId, plan: Decisions.Plan) => {
    const takes = plan.slot === "take" && !taken.has(unitId);
    if (takes || (plan.resumedBy !== null && taken.has(unitId))) {
      taken.set(unitId, plan.memory.readyBy ?? 0);
    }
    const freed = plan.slot === "free" && taken.delete(unitId);
    const queued = plan.row === "queued";
    const left = !queued && waiting.delete(unitId) && !takes;
    if (queued) waiting.set(unitId, Number.POSITIVE_INFINITY);
    return { takes, freed, left };
  };

  /** Keeps the unit's slot, if it has one, for as long as alloco holds it paused. */
  const pause = (unitId: Ids.UnitId) => {
    if (taken.has(unitId)) taken.set(unitId, Number.POSITIVE_INFINITY);
  };

  return { taken, waiting, gather, look, settle, pause };
};
