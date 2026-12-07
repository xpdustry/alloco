import * as Arr from "effect/Array";

export type Edge = readonly [unit: string, startsAfter: string];

const successorsOf = (edges: ReadonlyArray<Edge>): ReadonlyMap<string, ReadonlyArray<string>> => {
  const successors = new Map<string, Array<string>>();
  for (const [unit, after] of edges) {
    const list = successors.get(unit) ?? [];
    list.push(after);
    successors.set(unit, list);
  }
  return successors;
};

const trace = (parent: ReadonlyMap<string, string | null>, node: string) => {
  const path = [node];
  for (let step = parent.get(node); step !== null && step !== undefined; step = parent.get(step)) {
    path.unshift(step);
  }
  return path;
};

const pathBetween = (
  successors: ReadonlyMap<string, ReadonlyArray<string>>,
  from: string,
  to: string,
): ReadonlyArray<string> | undefined => {
  const parent = new Map<string, string | null>([[from, null]]);
  const queue = [from];
  for (let node = queue.shift(); node !== undefined; node = queue.shift()) {
    if (node === to) return trace(parent, node);
    const unseen = Arr.filter(successors.get(node) ?? [], (next) => !parent.has(next));
    for (const next of unseen) {
      parent.set(next, node);
      queue.push(next);
    }
  }
  return undefined;
};

/**
 * Checks whether replacing `unitId`'s dependencies with `startsAfter` introduces a cycle; returns
 * the cycle path starting and ending at `unitId`, or `undefined` if acyclic.
 */
export const wouldCreateCycle = (
  edges: ReadonlyArray<Edge>,
  unitId: string,
  startsAfter: ReadonlyArray<string>,
): ReadonlyArray<string> | undefined => {
  const others = Arr.filter(edges, ([unit]) => unit !== unitId);
  const successors = successorsOf(others);
  for (const after of startsAfter) {
    if (after === unitId) return [unitId, unitId];
    const back = pathBetween(successors, after, unitId);
    if (back !== undefined) return [unitId, ...back];
  }
  return undefined;
};
