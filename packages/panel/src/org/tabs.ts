import { ALLOWED, type Capability, useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { ORG_TABS, type OrgTab } from "../navigation/router.ts";

export const ORG_TAB_LABELS: Readonly<Record<OrgTab, string>> = {
  members: "Members",
  roles: "Roles",
  budget: "Budget",
  integrations: "Integrations",
  settings: "Settings",
};

export const shown = (gate: Capability) => gate.state !== "denied";

/** What opening each section takes. The organisation's own settings are open to all its members. */
export const orgTabChecks = (org: string) => {
  const scope = `org:${org}`;
  return {
    members: { action: "member.list", targets: { scope } },
    roles: { action: "role.list", targets: { org } },
    budget: { action: "config.read", targets: { scope } },
    integrations: { action: "network.read", targets: { scope } },
    settings: null,
  } as const satisfies Readonly<Record<OrgTab, Schemas["Check"] | null>>;
};

export const useOrgTabGates = (org: string): Readonly<Record<OrgTab, Capability>> => {
  const checks = orgTabChecks(org);
  return {
    members: useCapability(checks.members),
    roles: useCapability(checks.roles),
    budget: useCapability(checks.budget),
    integrations: useCapability(checks.integrations),
    settings: ALLOWED,
  };
};

export const visibleTabs = (gates: Readonly<Record<OrgTab, Capability>>) =>
  ORG_TABS.filter((tab) => shown(gates[tab]));
