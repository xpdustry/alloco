import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Pin, Plus } from "lucide-react";
import { useState, type ReactNode } from "react";

import { useCapability } from "../api/capabilities.ts";
import { projectQuery, unitsQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { useSampleHistories } from "../api/events.ts";
import { operationsQuery } from "../api/operations.ts";
import { dataOf, remoteOf } from "../api/remote.ts";
import { volumesQuery } from "../api/storage.ts";
import { HistoryList } from "../history/HistoryList.tsx";
import { useMe } from "../navigation/me.ts";
import { navigate, paths, type ProjectTab } from "../navigation/router.ts";
import { OperationList } from "../operations/OperationList.tsx";
import { AccessTab } from "../org/AccessTab.tsx";
import { togglePin, usePins } from "../pins/pins.ts";
import { GatedPane } from "../ui/GatedPane.tsx";
import { Loaded, Remote } from "../ui/Loaded.tsx";
import { Page } from "../ui/Page.tsx";
import { Button } from "../ui/shadcn/button.tsx";
import { Empty, EmptyContent, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/shadcn/empty.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/shadcn/tooltip.tsx";
import { Tabs } from "../ui/Tabs.tsx";
import { ServerCard } from "../units/ServerCard.tsx";
import { pulseOf, sortedBy, type SortKey } from "../units/telemetry.ts";
import { VariablesPanel } from "../variables/VariablesPanel.tsx";
import { AddressesGrid } from "./AddressesGrid.tsx";
import { BuildsTab } from "./BuildsTab.tsx";
import { IconPicker } from "./IconPicker.tsx";
import { lookOf, useLooks } from "./look.ts";
import { ProjectIcon } from "./ProjectIcon.tsx";
import { ProjectMenu } from "./ProjectMenu.tsx";
import { PulseStrip } from "./ProjectPulse.tsx";
import { useProjectTabGates, visibleProjectTabs } from "./tabs.ts";
import { Volumes } from "./Volumes.tsx";

type Project = Schemas["Project"];
type Unit = Schemas["Unit"];

function NewServerButton({
  org,
  project,
  variant = "default",
}: {
  readonly org: string;
  readonly project: Project;
  readonly variant?: "default" | "outline";
}) {
  const create = useCapability({ action: "unit.create", targets: { project: project.id } });
  if (!create.allowed) return null;
  return (
    <Button variant={variant} onClick={() => navigate(paths.newServer(org, project.id))}>
      <Plus />
      New server
    </Button>
  );
}

const useUnfinished = (scope: string) => {
  const running = useInfiniteQuery(operationsQuery(scope, "running")).data?.pages[0];
  const stuck = useInfiniteQuery(operationsQuery(scope, "needs_attention")).data?.pages[0];
  if (stuck?.operations.length)
    return (
      <span className="text-warning-foreground">
        {stuck.operations.length}
        {stuck.nextBefore === null ? "" : "+"}{" "}
        {stuck.operations.length === 1 ? "operation needs" : "operations need"} attention
      </span>
    );
  if (running?.operations.length)
    return (
      <span className="text-muted-foreground">
        {running.operations.length}
        {running.nextBefore === null ? "" : "+"}{" "}
        {running.operations.length === 1 ? "operation" : "operations"} running
      </span>
    );
  return undefined;
};

function Servers({
  org,
  project,
  units,
}: {
  readonly org: string;
  readonly project: Project;
  readonly units: ReadonlyArray<Unit>;
}) {
  if (units.length === 0) {
    return (
      <Empty className="py-10">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <Plus />
          </EmptyMedia>
          <EmptyTitle className="wrap-anywhere">No servers in {project.name}</EmptyTitle>
        </EmptyHeader>
        <EmptyContent>
          <NewServerButton org={org} project={project} variant="outline" />
        </EmptyContent>
      </Empty>
    );
  }
  return <Fleet org={org} units={units} />;
}

function Fleet({ org, units }: { readonly org: string; readonly units: ReadonlyArray<Unit> }) {
  const histories = useSampleHistories();
  const [sort, setSort] = useState<SortKey | null>(null);
  return (
    <div className="flex flex-col gap-4">
      <PulseStrip pulse={pulseOf(units, histories)} sort={sort} onSort={setSort} />
      <div className="grid grid-cards gap-3">
        {sortedBy(units, histories, sort).map((unit) => (
          <ServerCard key={unit.id} org={org} unit={unit} />
        ))}
      </div>
    </div>
  );
}

function History({
  org,
  project,
  units,
}: {
  readonly org: string;
  readonly project: Project;
  readonly units: ReadonlyArray<Unit>;
}) {
  const scope = `project:${project.id}`;
  const notice = useUnfinished(scope);
  return (
    <HistoryList
      scope={scope}
      extra={{ label: "Operations", content: <OperationList scope={scope} />, notice }}
      units={new Map(units.map((unit) => [unit.id, { name: unit.name, org }]))}
    />
  );
}

const LABELS: Readonly<Record<ProjectTab, string>> = {
  servers: "Servers",
  builds: "Builds",
  volumes: "Volumes",
  variables: "Variables",
  network: "Network",
  access: "Access",
  history: "Activity",
};

function Count({ children }: { readonly children: ReactNode }) {
  return <span className="text-xs text-muted-foreground tabular-nums">{children}</span>;
}

function ProjectView({
  org,
  project,
  tab,
}: {
  readonly org: string;
  readonly project: Project;
  readonly tab: ProjectTab;
}) {
  const person = useMe().person.id;
  const pins = usePins(person);
  const looks = useLooks();
  const look = lookOf(looks, project.id);
  const pinned = pins.includes(project.id);
  const [picking, setPicking] = useState(false);
  const gates = useProjectTabGates(project.id);
  const units = useQuery(unitsQuery(project.id));
  const volumes = useQuery({ ...volumesQuery(project.id), enabled: gates.volumes.allowed }).data
    ?.volumes.length;
  const read = remoteOf(units, (data) => data.units);
  const list = dataOf(read);
  const running = list?.filter((unit) => unit.observedState === "running").length;
  const counts: Partial<Record<ProjectTab, number | undefined>> = {
    servers: list?.length,
    volumes,
  };
  const withUnits = (pane: (units: ReadonlyArray<Schemas["Unit"]>) => ReactNode) => () => (
    <Remote data={read} retrying={units.isFetching}>
      {pane}
    </Remote>
  );
  const panes: Readonly<Record<ProjectTab, () => ReactNode>> = {
    servers: withUnits((each) => <Servers org={org} project={project} units={each} />),
    builds: () => <BuildsTab org={org} project={project.id} />,
    volumes: () => <Volumes org={org} project={project.id} />,
    variables: () => <VariablesPanel owner={{ kind: "project", id: project.id }} />,
    network: withUnits((each) => <AddressesGrid org={org} units={each} />),
    access: () => <AccessTab org={org} scope={`project:${project.id}`} />,
    history: withUnits((each) => <History org={org} project={project} units={each} />),
  };
  return (
    <Page
      icon={
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                aria-label={`Change icon for ${project.name}`}
                onClick={() => setPicking(true)}
                className="cursor-pointer rounded-lg focus-ring transition hover:ring-1 hover:ring-border"
              />
            }
          >
            <ProjectIcon look={look} className="size-10 rounded-lg [&_svg]:size-5" />
          </TooltipTrigger>
          <TooltipContent>Change icon</TooltipContent>
        </Tooltip>
      }
      title={project.name}
      description={
        list === undefined ? undefined : (
          <>
            <span>
              {running} of {list.length} running
            </span>
            {pinned ? (
              <span className="inline-flex items-center gap-1 text-xs">
                <Pin aria-hidden className="size-3" />
                Pinned
              </span>
            ) : null}
          </>
        )
      }
      actions={
        <>
          <NewServerButton org={org} project={project} />
          <ProjectMenu
            org={org}
            project={project}
            look={look}
            pinned={pinned}
            onTogglePin={() => togglePin(person, project.id)}
            onPickIcon={() => setPicking(true)}
            includeNewServer={false}
            trigger={
              <Button variant="ghost" size="icon" aria-label={`Actions for ${project.name}`} />
            }
          />
        </>
      }
    >
      <Tabs
        label="Project sections"
        items={visibleProjectTabs(gates).map((id) => ({
          id,
          label: (
            <>
              {LABELS[id]}
              {counts[id] === undefined ? null : <Count>{counts[id]}</Count>}
            </>
          ),
        }))}
        value={tab}
        onChange={(next) => navigate(paths.project(org, project.id, next))}
      />
      <GatedPane gate={gates[tab]}>{panes[tab]}</GatedPane>
      {picking ? (
        <IconPicker
          project={project.id}
          name={project.name}
          look={look}
          onClose={() => setPicking(false)}
        />
      ) : null}
    </Page>
  );
}

export function ProjectPage({
  org,
  project,
  tab,
}: {
  readonly org: string;
  readonly project: string;
  readonly tab: ProjectTab;
}) {
  const snapshot = useQuery(projectQuery(project));
  return (
    <Loaded query={snapshot} className="m-8">
      {({ project: loaded }) => <ProjectView org={org} project={loaded} tab={tab} />}
    </Loaded>
  );
}
