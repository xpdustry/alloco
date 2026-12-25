import { Access, type Ids } from "@alloco/contract";

import { type OrgTab } from "../navigation/routes.ts";

export const orgTabCheck = (orgId: Ids.OrgId, tab: OrgTab): Access.Check | null => {
  const scope = Access.orgScope(orgId);
  switch (tab) {
    case "members":
      return { action: "member.list", targets: { scope } };
    case "roles":
      return { action: "role.list", targets: { org: orgId } };
    case "budget":
      return { action: "config.read", targets: { scope } };
    case "integrations":
      return { action: "network.read", targets: { scope } };
    case "shared":
      return { action: "share.list", targets: { org: orgId } };
    case "settings":
      return null;
  }
};
