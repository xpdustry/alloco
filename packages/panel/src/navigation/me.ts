import type { Permissions } from "@alloco/contract/pure";
import { createContext, useContext } from "react";

import type { Schemas } from "../api/client.ts";
import { NODE_TABS, type NodeTab } from "./router.ts";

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

/**
 * What the node checks on itself to answer each of its pages: listing accounts and roles takes
 * `members.read`, the rest `node.read`.
 */
const NODE_TAB_NEEDS: Readonly<Record<NodeTab, Permissions.PermissionId>> = {
  health: "node.read",
  people: "members.read",
  roles: "members.read",
  system: "node.read",
  logs: "node.read",
  history: "node.read",
};

/** The node's pages `me` may open, in order: none, and the node is no page of theirs. */
export const nodeTabsOf = (me: {
  readonly node: ReadonlyArray<Permissions.PermissionId>;
}): ReadonlyArray<NodeTab> => NODE_TABS.filter((tab) => holdsOnNode(me, NODE_TAB_NEEDS[tab]));

/**
 * The page of the node `me` sees at `tab`: that one, or the first they may open where they may not
 * open it. None, where the node is no page of theirs.
 */
export const nodeTabFor = (me: Parameters<typeof nodeTabsOf>[0], tab: NodeTab) => {
  const tabs = nodeTabsOf(me);
  return tabs.includes(tab) ? tab : tabs[0];
};

export const useNodeTabs = (): ReadonlyArray<NodeTab> => nodeTabsOf(useMe());

/** The organisation on screen: the address's own, else the one visited last. */
export const ShownOrgContext = createContext<string | null>(null);

export const useShownOrg = () => useContext(ShownOrgContext);
