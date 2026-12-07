import { createContext, useContext } from "react";

import type { Schemas } from "../api/client.ts";

export const MeContext = createContext<Schemas["Me"] | null>(null);

/** Returns the signed-in session inside Shell. */
export const useMe = (): Schemas["Me"] => {
  const me = useContext(MeContext);
  if (me === null) throw new Error("useMe must be called inside Shell.");
  return me;
};
