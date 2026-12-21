import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Pin, Plus } from "lucide-react";
import { useState, type ReactNode } from "react";

import { useCapability } from "../api/capabilities.ts";
import { orgQuery, unitsQuery, useProject } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { operationsQuery } from "../api/operations.ts";
import { isNotFound } from "../api/problem.ts";
import { dataOf, remoteOf } from "../api/remote.ts";
import { volumesQuery } from "../api/storage.ts";
import { HistoryList } from "../history/HistoryList.tsx";
import { MobileSectionList, useSectionNavigation } from "../navigation/MobileSections.tsx";
import { navigate, paths, type ProjectTab } from "../navigation/router.ts";
import { metaOf } from "../navigation/routes.ts";
import { useShell } from "../navigation/shell.ts";
import { OperationList } from "../operations/OperationList.tsx";
import { AccessTab } from "../org/AccessTab.tsx";
import { useProjectPins, useTogglePin } from "../pins/pins.ts";
import { GatedPane } from "../ui/GatedPane.tsx";
import { Loaded, Remote } from "../ui/Loaded.tsx";
import { Page } from "../ui/Page.tsx";
import { FactLine, PendingFor, PendingHeader, ROUND } from "../ui/ScreenHeader.tsx";
import { SectionNav } from "../ui/SectionNav.tsx";
import { Button } from "../ui/shadcn/button.tsx";
import { Empty, EmptyContent, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/shadcn/empty.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/shadcn/tooltip.tsx";
import { isRunning } from "../units/UnitState.tsx";
import { VariablesPanel } from "../variables/VariablesPanel.tsx";
import { AddressesGrid } from "./AddressesGrid.tsx";
import { BuildsTab } from "./BuildsTab.tsx";
import { CustomizeProjectDialog } from "./CustomizeProjectDialog.tsx";
import { Fleet } from "./Fleet.tsx";
import { lookOf, type Look } from "./look.ts";
import { MobileAddresses } from "./MobileAddresses.tsx";
import { LABELS, SECONDARY, secondary } from "./ProjectDock.tsx";
import { ProjectIcon } from "./ProjectIcon.tsx";
import { ProjectMenu } from "./ProjectMenu.tsx";
import { useProjectTabGates, visibleProjectTabs } from "./tabs.ts";
import { Volumes } from "./Volumes.tsx";

type Project = Schemas["Project"];
type Unit = Schemas["Unit"];

function NewServerButton({
  org,
  project,
  iconOnly = false,
}: {
  readonly org: string;
  readonly project: Project;
  readonly iconOnly?: boolean;
}) {
  const create = useCapability({ action: "unit.create", targets: { project: project.id } });
  if (create.state === "checking" && iconOnly)
    return <span aria-hidden className="size-9 shrink-0" />;
  if (!create.allowed) return null;
  if (iconOnly) {
    return (
      <Button
        aria-label="New server"
        variant="ghost"
        size="icon"
        className={ROUND}
        onClick={() => navigate(paths.newServer(org, project.id))}
      >
        <Plus />
      </Button>
    );
  }
  return (
    <Button
      aria-label="New server"
      variant="outline"
      className="border-white/20 bg-sidebar text-foreground hover:bg-card dark:border-white/20 dark:bg-sidebar dark:hover:bg-card"
      onClick={() => navigate(paths.newServer(org, project.id))}
    >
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
      <Empty className="px-4 py-10">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <Plus />
          </EmptyMedia>
          <EmptyTitle className="wrap-anywhere">No servers in {project.name}</EmptyTitle>
        </EmptyHeader>
        <EmptyContent>
          <NewServerButton org={org} project={project} />
        </EmptyContent>
      </Empty>
    );
  }
  return <Fleet org={org} project={project.id} units={units} />;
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

function Count({ children }: { readonly children: number | undefined }) {
  return (
    <span className="min-w-4 text-center text-xs text-muted-foreground tabular-nums">
      {children}
    </span>
  );
}

function OrgName({ org }: { readonly org: string }) {
  return useQuery(orgQuery(org)).data?.organisation.name ?? "Fleet";
}

/** The project's icon, which opens its customisation for whoever may change it. */
function ProjectMark({
  project,
  look,
  onCustomize,
}: {
  readonly project: Project;
  readonly look: Look;
  readonly onCustomize: (() => void) | null;
}) {
  const icon = (
    <ProjectIcon
      look={look}
      className="size-11 rounded-xl ring-1 ring-current/15 ring-inset [&_svg]:size-5"
    />
  );
  if (onCustomize === null) return icon;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-label={`Customize ${project.name}`}
            onClick={onCustomize}
            className="shrink-0 cursor-pointer rounded-xl focus-ring hover:ring-1 hover:ring-border"
          />
        }
      >
        {icon}
      </TooltipTrigger>
      <TooltipContent>Customize project</TooltipContent>
    </Tooltip>
  );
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
  const mobile = useShell() === "phone";

  const pins = useProjectPins();
  const togglePin = useTogglePin();
  const look = lookOf(project);
  const pinned = pins.includes(project.id);
  const update = useCapability({ action: "project.update", targets: { project: project.id } });
  const [customizing, setCustomizing] = useState(false);
  const gates = useProjectTabGates(project.id);
  const units = useQuery(unitsQuery(project.id));
  const volumes = useQuery({ ...volumesQuery(project.id), enabled: gates.volumes.allowed }).data
    ?.volumes.length;
  const read = remoteOf(units, (data) => data.units);
  const list = dataOf(read);
  const running = list?.filter(isRunning).length;
  const counts: Partial<Record<ProjectTab, number | undefined>> = {
    servers: list?.length,
    volumes,
  };
  const withUnits = (pane: (units: ReadonlyArray<Schemas["Unit"]>) => ReactNode) => () => (
    <Remote data={read} retrying={units.isFetching} className={mobile ? "m-4" : undefined}>
      {pane}
    </Remote>
  );
  const panes: Readonly<Record<ProjectTab, () => ReactNode>> = {
    servers: withUnits((each) => <Servers org={org} project={project} units={each} />),
    builds: () => <BuildsTab key={project.id} org={org} project={project.id} />,
    volumes: () => <Volumes org={org} project={project.id} />,
    variables: () => (
      <VariablesPanel key={project.id} owner={{ kind: "project", id: project.id }} />
    ),
    network: withUnits((each) =>
      mobile ? (
        <MobileAddresses org={org} units={each} />
      ) : (
        <AddressesGrid org={org} units={each} />
      ),
    ),
    access: () => <AccessTab target={{ kind: "project", org, project: project.id }} />,
    history: withUnits((each) => <History org={org} project={project} units={each} />),
  };
  const visible = visibleProjectTabs(gates);
  const { moreOpen, select } = useSectionNavigation(tab, mobile, (id) =>
    paths.project(org, project.id, id),
  );
  const other = visible
    .filter(secondary)
    .map((id) => ({ id, label: LABELS[id], icon: SECONDARY[id] }));
  const customization = customizing ? (
    <CustomizeProjectDialog project={project} onClose={() => setCustomizing(false)} />
  ) : null;
  const menu = (
    <ProjectMenu
      org={org}
      project={project}
      pinned={pinned}
      onTogglePin={() => togglePin({ projectId: project.id })}
      onCustomize={() => setCustomizing(true)}
      includeNewServer={false}
      trigger={
        <Button
          variant="ghost"
          size="icon"
          className={ROUND}
          aria-label={`Actions for ${project.name}`}
        />
      }
    />
  );
  const facts =
    list === undefined ? null : (
      <span className="shrink-0">
        {running} of {list.length} running
      </span>
    );
  return (
    <Page
      artwork={{ id: project.id, look }}
      icon={
        <ProjectMark
          project={project}
          look={look}
          onCustomize={update.allowed ? () => setCustomizing(true) : null}
        />
      }
      title={
        <span className="inline-flex max-w-full min-w-0 items-center gap-1.5">
          <span className="phone:truncate">{project.name}</span>
          {pinned ? <Pin role="img" aria-label="Pinned" className="size-3.5 shrink-0" /> : null}
        </span>
      }
      description={facts}
      actions={
        <>
          <NewServerButton org={org} project={project} />
          {menu}
        </>
      }
      up={metaOf({ page: "project", org, project: project.id, tab }).parent}
      phone={{
        meta: (
          <FactLine>
            <span className="truncate">
              <OrgName org={org} />
            </span>
            {facts}
          </FactLine>
        ),
        actions: (
          <>
            <NewServerButton org={org} project={project} iconOnly />
            {menu}
          </>
        ),
      }}
      nav={
        <SectionNav
          label="Project sections"
          items={visible.map((id) => ({
            id,
            label: (
              <>
                {LABELS[id]}
                {id in counts && !mobile ? <Count>{counts[id]}</Count> : null}
              </>
            ),
            to: paths.project(org, project.id, id),
          }))}
          value={tab}
        />
      }
    >
      <div key={moreOpen ? "more" : tab} className="flex min-w-0 flex-1 flex-col gap-3 phone:gap-2">
        {moreOpen ? (
          <MobileSectionList
            label="More project sections"
            items={other}
            value={tab}
            onChange={select}
          />
        ) : (
          <GatedPane gate={gates[tab]}>{panes[tab]}</GatedPane>
        )}
      </div>
      {customization}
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
  const snapshot = useProject(org, project);
  const { parent } = metaOf({ page: "project", org, project, tab });
  return (
    <>
      {isNotFound(snapshot.error) ? <PendingHeader label="Project" up={parent} /> : null}
      <PendingFor query={snapshot} label="Project" up={parent} />
      <Loaded query={snapshot} className="m-8 phone:m-4">
        {({ project: loaded }) => <ProjectView org={org} project={loaded} tab={tab} />}
      </Loaded>
    </>
  );
}
