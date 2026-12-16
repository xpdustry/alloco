import { Activity, Box, CodeXml, Ellipsis, Globe, HardDrive, Hammer, Users } from "lucide-react";

import { useProject } from "../api/catalog.ts";
import { remoteOf } from "../api/remote.ts";
import { useSectionNavigation } from "../navigation/MobileSections.tsx";
import { paths, type ProjectTab } from "../navigation/router.ts";
import { JumpButton, WorkspaceDock } from "../navigation/ServerJump.tsx";
import { shown } from "../org/tabs.ts";
import { useProjectTabGates } from "./tabs.ts";

export const LABELS: Readonly<Record<ProjectTab, string>> = {
  servers: "Servers",
  builds: "Builds",
  volumes: "Volumes",
  variables: "Variables",
  network: "Network",
  access: "Access",
  history: "Activity",
};

export const SECONDARY = {
  volumes: HardDrive,
  variables: CodeXml,
  network: Globe,
  access: Users,
  history: Activity,
};

export const secondary = (id: ProjectTab): id is keyof typeof SECONDARY => id in SECONDARY;

export function ProjectDock({
  org,
  project,
  tab,
}: {
  readonly org: string;
  readonly project: string;
  readonly tab: ProjectTab;
}) {
  const navigation = useSectionNavigation(tab, true, (id) => paths.project(org, project, id));
  const { moreOpen, select } = navigation;
  const gates = useProjectTabGates(project);
  const snapshot = useProject(org, project);
  const { state } = remoteOf(snapshot, (data) => data.project);
  if (state === "loading") return null;
  if (state === "failed") {
    return <WorkspaceDock org={org} active={null} />;
  }
  const section = !moreOpen && secondary(tab) ? LABELS[tab] : undefined;
  const active = moreOpen || secondary(tab) ? "more" : tab;
  const items = [
    { id: "servers", label: LABELS.servers, icon: Box },
    ...(shown(gates.builds) ? [{ id: "builds", label: LABELS.builds, icon: Hammer } as const] : []),
    {
      id: "more",
      label: section ?? "More",
      icon: secondary(tab) && !moreOpen ? SECONDARY[tab] : Ellipsis,
    },
  ] as const;
  return (
    <nav aria-label="Project sections" data-phone-dock="">
      <div data-destinations="">
        {items.map(({ id, label, icon: Glyph }) => (
          <button
            key={id}
            type="button"
            className="min-w-0 focus-ring-inset"
            aria-label={id === "more" && section ? `${section}, more sections` : undefined}
            aria-current={active === id ? "page" : undefined}
            onClick={() => select(id)}
          >
            <Glyph aria-hidden />
            <span className="max-w-full truncate">{label}</span>
          </button>
        ))}
      </div>
      <JumpButton />
    </nav>
  );
}
