import { ALLOWED, type Capability, useCapability } from "../api/capabilities.ts";
import { PROJECT_TABS, type ProjectTab } from "../navigation/router.ts";
import { shown } from "../org/tabs.ts";

export const PROJECT_TAB_LABELS: Readonly<Record<ProjectTab, string>> = {
  servers: "Servers",
  builds: "Builds",
  volumes: "Volumes",
  variables: "Variables",
  network: "Network",
  access: "Access",
  history: "Activity",
};

const OPEN: Capability = ALLOWED;

const projectTabGates = (rights: {
  readonly configRead: Capability;
  readonly access: Capability;
  readonly builds: Capability;
}): Readonly<Record<ProjectTab, Capability>> => ({
  servers: OPEN,
  builds: rights.builds,
  volumes: rights.configRead,
  variables: rights.configRead,
  network: OPEN,
  access: rights.access,
  history: OPEN,
});

export const useProjectTabGates = (project: string) => {
  const scope = `project:${project}`;
  return projectTabGates({
    configRead: useCapability({ action: "config.read", targets: { scope } }),
    access: useCapability({ action: "member.list", targets: { scope } }),
    builds: useCapability({ action: "build.list", targets: { project } }),
  });
};

export const visibleProjectTabs = (gates: Readonly<Record<ProjectTab, Capability>>) =>
  PROJECT_TABS.filter((tab) => shown(gates[tab]));
