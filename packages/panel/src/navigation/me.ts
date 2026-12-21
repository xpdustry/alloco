import type { Permissions } from "@alloco/contract/pure";
import { createContext, useContext } from "react";

import type { Schemas } from "../api/client.ts";

export const MeContext = createContext<Schemas["Me"] | null>(null);

/** Returns the signed-in session inside Shell. */
export const useMe = (): Schemas["Me"] => {
  const me = useContext(MeContext);
  if (me === null) throw new Error("useMe must be called inside Shell.");
  return me;
};

/** Whether the credential holds `permission` on the whole node. */
export const holdsOnNode = (
  me: { readonly node: ReadonlyArray<Permissions.PermissionId> },
  permission: Permissions.PermissionId,
) => me.node.includes(permission);

export const useHoldsOnNode = (permission: Permissions.PermissionId): boolean =>
  holdsOnNode(useMe(), permission);
