import type { Catalog } from "@alloco/contract";

type Unit = Catalog.Unit;

export const waitingOn = (
  units: ReadonlyArray<Pick<Unit, "id" | "startsAfter">>,
  unitId: string,
): ReadonlySet<string> => {
  const found = new Set<string>();
  const queue = [unitId];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    for (const { id, startsAfter } of units) {
      if (id === unitId || found.has(id) || !startsAfter.some((each) => each === next)) continue;
      found.add(id);
      queue.push(id);
    }
  }
  return found;
};
