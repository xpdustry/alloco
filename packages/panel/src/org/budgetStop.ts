import { Bytes } from "@alloco/contract/pure";

import type { Schemas } from "../api/client.ts";
import { amountWithUnit } from "./usage.ts";

type Budget = Schemas["Budget"];
type Held = Schemas["Held"];
type BudgetHold = Schemas["BudgetHold"];

export interface Holder {
  readonly id: string;
  readonly name: string;
  readonly project: string;
  readonly cpuMillis: number;
  readonly memoryMiB: number;
}

export interface Shortfall {
  readonly cpuMillis: number | null;
  readonly memoryMiB: number | null;
}

export interface Named {
  readonly name: string;
  readonly project: string;
}

/** Excludes operation holds that outlive a container stop; ranks by memory then CPU because memory is the tighter node bottleneck. */
export const holdersOf = (
  holds: ReadonlyArray<BudgetHold>,
  names: ReadonlyMap<string, Named>,
): ReadonlyArray<Holder> => {
  const byUnit = new Map<string, Holder>();
  for (const hold of holds) {
    const { unitId } = hold;
    if (unitId === null || hold.ownerOperationId !== null) continue;
    if (!hold.users.some((user) => user.kind === "runtime")) continue;
    const named = names.get(unitId) ?? { name: unitId, project: "" };
    const known = byUnit.get(unitId);
    byUnit.set(unitId, {
      id: unitId,
      ...named,
      cpuMillis: (known?.cpuMillis ?? 0) + hold.cpuMillis,
      memoryMiB: (known?.memoryMiB ?? 0) + hold.memoryMiB,
    });
  }
  return [...byUnit.values()].toSorted(
    (a, b) =>
      b.memoryMiB - a.memoryMiB || b.cpuMillis - a.cpuMillis || a.name.localeCompare(b.name),
  );
};

const over = (held: number, budget: number | null, freed: number) =>
  budget === null ? null : held - freed - budget;

export const shortfallOf = (
  held: Pick<Held, "cpuMillis" | "memoryMiB">,
  budget: Pick<Budget, "cpuMillis" | "memoryMiB">,
  stopping: ReadonlyArray<Holder>,
): Shortfall => ({
  cpuMillis: over(
    held.cpuMillis,
    budget.cpuMillis,
    stopping.reduce((sum, each) => sum + each.cpuMillis, 0),
  ),
  memoryMiB: over(
    held.memoryMiB,
    budget.memoryMiB,
    stopping.reduce((sum, each) => sum + each.memoryMiB, 0),
  ),
});

export const isOver = (shortfall: Shortfall) =>
  (shortfall.cpuMillis ?? 0) > 0 || (shortfall.memoryMiB ?? 0) > 0;

const needOf = (
  held: Pick<Held, "cpuMillis" | "memoryMiB">,
  budget: Pick<Budget, "cpuMillis" | "memoryMiB">,
) => ({
  cpuMillis: Math.max(0, over(held.cpuMillis, budget.cpuMillis, 0) ?? 0),
  memoryMiB: Math.max(0, over(held.memoryMiB, budget.memoryMiB, 0) ?? 0),
});

type Need = ReturnType<typeof needOf>;

const covers = (cpuMillis: number, memoryMiB: number, need: Need) =>
  cpuMillis >= need.cpuMillis && memoryMiB >= need.memoryMiB;

/** Exact branch-and-bound limit (at most 2^18 subsets); larger sets use the greedy heuristic. */
const EXACT_LIMIT = 18;

/** Finds the smallest subset freeing need (minimizing total freed on ties) via iterative-deepening DFS with suffix-sum pruning. */
const fewestExact = (holders: ReadonlyArray<Holder>, need: Need): ReadonlyArray<number> => {
  const count = holders.length;
  const suffix = Array.from({ length: count + 1 }, () => ({ cpuMillis: 0, memoryMiB: 0 }));
  for (let index = count - 1; index >= 0; index -= 1) {
    const holder = holders[index];
    const after = suffix[index + 1];
    if (holder === undefined || after === undefined) continue;
    suffix[index] = {
      cpuMillis: after.cpuMillis + holder.cpuMillis,
      memoryMiB: after.memoryMiB + holder.memoryMiB,
    };
  }
  const total = suffix[0] ?? { cpuMillis: 0, memoryMiB: 0 };
  const costOf = (cpuMillis: number, memoryMiB: number) =>
    cpuMillis / Math.max(1, total.cpuMillis) + memoryMiB / Math.max(1, total.memoryMiB);
  for (let size = 1; size <= count; size += 1) {
    let best: { readonly picked: ReadonlyArray<number>; readonly cost: number } | undefined;
    const visit = (
      from: number,
      picked: ReadonlyArray<number>,
      cpuMillis: number,
      memoryMiB: number,
    ) => {
      if (picked.length === size) {
        if (!covers(cpuMillis, memoryMiB, need)) return;
        const cost = costOf(cpuMillis, memoryMiB);
        if (best === undefined || cost < best.cost) best = { picked, cost };
        return;
      }
      const rest = suffix[from];
      if (
        rest === undefined ||
        !covers(cpuMillis + rest.cpuMillis, memoryMiB + rest.memoryMiB, need)
      ) {
        return;
      }
      for (let index = from; index <= count - (size - picked.length); index += 1) {
        const holder = holders[index];
        if (holder === undefined) continue;
        visit(
          index + 1,
          [...picked, index],
          cpuMillis + holder.cpuMillis,
          memoryMiB + holder.memoryMiB,
        );
      }
    };
    visit(0, [], 0, 0);
    if (best !== undefined) return best.picked;
  }
  return holders.map((_, index) => index);
};

const coverage = (holder: Holder, left: Need) =>
  (left.cpuMillis === 0 ? 0 : Math.min(holder.cpuMillis, left.cpuMillis) / left.cpuMillis) +
  (left.memoryMiB === 0 ? 0 : Math.min(holder.memoryMiB, left.memoryMiB) / left.memoryMiB);

/** Greedy fallback for large server counts: picks servers covering the most remaining need, then prunes redundant picks smallest-first. */
const fewestGreedy = (holders: ReadonlyArray<Holder>, need: Need): ReadonlyArray<number> => {
  const picked: Array<number> = [];
  let left = need;
  while (left.cpuMillis > 0 || left.memoryMiB > 0) {
    let next: number | undefined;
    for (const [index, holder] of holders.entries()) {
      if (picked.includes(index)) continue;
      const best = next === undefined ? undefined : holders[next];
      if (best === undefined || coverage(holder, left) > coverage(best, left)) next = index;
    }
    const holder = next === undefined ? undefined : holders[next];
    if (next === undefined || holder === undefined || coverage(holder, left) === 0) break;
    picked.push(next);
    left = {
      cpuMillis: Math.max(0, left.cpuMillis - holder.cpuMillis),
      memoryMiB: Math.max(0, left.memoryMiB - holder.memoryMiB),
    };
  }
  const freed = (indices: ReadonlyArray<number>) =>
    indices.reduce(
      (sum, index) => ({
        cpuMillis: sum.cpuMillis + (holders[index]?.cpuMillis ?? 0),
        memoryMiB: sum.memoryMiB + (holders[index]?.memoryMiB ?? 0),
      }),
      { cpuMillis: 0, memoryMiB: 0 },
    );
  for (const index of picked.toReversed()) {
    const without = picked.filter((each) => each !== index);
    const rest = freed(without);
    if (covers(rest.cpuMillis, rest.memoryMiB, need)) picked.splice(picked.indexOf(index), 1);
  }
  return picked;
};

export const suggestedStops = (
  held: Pick<Held, "cpuMillis" | "memoryMiB">,
  budget: Pick<Budget, "cpuMillis" | "memoryMiB">,
  holders: ReadonlyArray<Holder>,
): ReadonlyArray<string> => {
  const need = needOf(held, budget);
  if (need.cpuMillis === 0 && need.memoryMiB === 0) return [];
  if (isOver(shortfallOf(held, budget, holders))) return holders.map((holder) => holder.id);
  const picked = new Set(
    holders.length <= EXACT_LIMIT ? fewestExact(holders, need) : fewestGreedy(holders, need),
  );
  return holders.filter((_, index) => picked.has(index)).map((holder) => holder.id);
};

const phrase = (shortfall: Shortfall, keep: (amount: number) => boolean, sign: 1 | -1) =>
  [
    shortfall.cpuMillis === null || !keep(shortfall.cpuMillis)
      ? null
      : amountWithUnit("cpu", Math.max(0, sign * shortfall.cpuMillis) / 1000),
    shortfall.memoryMiB === null || !keep(shortfall.memoryMiB)
      ? null
      : amountWithUnit("memory", Math.max(0, sign * shortfall.memoryMiB) * Bytes.MiB),
  ]
    .filter((each) => each !== null)
    .join(" and ");

export const headroomWords = (shortfall: Shortfall): string => {
  if (shortfall.cpuMillis === null && shortfall.memoryMiB === null)
    return "CPU and memory are unlimited";
  return isOver(shortfall)
    ? `${phrase(shortfall, (amount) => amount > 0, 1)} over`
    : `${phrase(shortfall, () => true, -1)} free`;
};
