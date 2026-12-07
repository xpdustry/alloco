import { ALLOWED, type Capability, useCapability } from "../api/capabilities.ts";
import { ORG_TABS, type OrgTab } from "../navigation/router.ts";

export const ORG_TAB_LABELS: Readonly<Record<OrgTab, string>> = {
  members: "Members",
  roles: "Roles",
  budget: "Budget",
  integrations: "Integrations",
  settings: "Settings",
};

const OPEN: Capability = ALLOWED;

export const shown = (gate: Capability) => gate.state !== "denied";

export const useOrgTabGates = (org: string): Readonly<Record<OrgTab, Capability>> => {
  const scope = `org:${org}`;
  return {
    members: useCapability({ action: "member.list", targets: { scope } }),
    roles: useCapability({ action: "role.list", targets: { org } }),
    budget: useCapability({ action: "config.read", targets: { scope } }),
    integrations: useCapability({ action: "network.read", targets: { scope } }),
    settings: OPEN,
  };
};

export const visibleTabs = (gates: Readonly<Record<OrgTab, Capability>>) =>
  ORG_TABS.filter((tab) => shown(gates[tab]));
