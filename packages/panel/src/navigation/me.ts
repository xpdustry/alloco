import { createContext, useContext } from "react";

import type { Schemas } from "../api/client.ts";

type Category = keyof Schemas["Levels"];
type Level = Schemas["Level"];

export const MeContext = createContext<Schemas["Me"] | null>(null);

/** Returns the signed-in session inside Shell. */
export const useMe = (): Schemas["Me"] => {
  const me = useContext(MeContext);
  if (me === null) throw new Error("useMe must be called inside Shell.");
  return me;
};

const RANK: Readonly<Record<Level, number>> = { none: 0, read: 1, write: 2, full: 3 };

/** Whether `held` includes `wanted`: each level includes the ones below it. */
export const atLeast = (held: Level, wanted: Level): boolean => RANK[held] >= RANK[wanted];

/** Whether the credential holds `level` in `category` on the whole node. */
export const holdsOnNode = (me: Pick<Schemas["Me"], "node">, category: Category, level: Level) =>
  atLeast(me.node[category], level);

export const useHoldsOnNode = (category: Category, level: Level): boolean =>
  holdsOnNode(useMe(), category, level);
