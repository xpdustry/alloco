import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Activity, ChevronLeft, CodeXml, Globe, Pin, Plus, Users } from "lucide-react";
import { useState, type ReactNode } from "react";

import { useCapability } from "../api/capabilities.ts";
import { orgQuery, unitsQuery, useProject } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { operationsQuery } from "../api/operations.ts";
import { dataOf, remoteOf } from "../api/remote.ts";
import { volumesQuery } from "../api/storage.ts";
import { HistoryList } from "../history/HistoryList.tsx";
import { Link } from "../navigation/Link.tsx";
import { useMe } from "../navigation/me.ts";
import {
  MobileSections,
  MobileSectionList,
  useSectionNavigation,
} from "../navigation/MobileSections.tsx";
import { navigate, paths, type ProjectTab } from "../navigation/router.ts";
import { OperationList } from "../operations/OperationList.tsx";
import { AccessTab } from "../org/AccessTab.tsx";
import { togglePin, usePins } from "../pins/pins.ts";
import { GatedPane } from "../ui/GatedPane.tsx";
import { Loaded, Remote } from "../ui/Loaded.tsx";
import { Page, ScreenHeading } from "../ui/Page.tsx";
import { Button } from "../ui/shadcn/button.tsx";
import { Empty, EmptyContent, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/shadcn/empty.tsx";
import { useIsMobile } from "../ui/shadcn/sidebar.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/shadcn/tooltip.tsx";
import { Tabs } from "../ui/Tabs.tsx";
import { isRunning } from "../units/UnitState.tsx";
import { VariablesPanel } from "../variables/VariablesPanel.tsx";
import { AddressesGrid } from "./AddressesGrid.tsx";
import { BuildsTab } from "./BuildsTab.tsx";
import { Fleet } from "./Fleet.tsx";
import { IconPicker } from "./IconPicker.tsx";
import { lookOf, useLooks, type Look } from "./look.ts";
import { MobileAddresses } from "./MobileAddresses.tsx";
import { ProjectIcon } from "./ProjectIcon.tsx";
import { ProjectMenu } from "./ProjectMenu.tsx";
import { useProjectTabGates, visibleProjectTabs } from "./tabs.ts";
import { Volumes } from "./Volumes.tsx";

type Project = Schemas["Project"];
type Unit = Schemas["Unit"];

function NewServerButton({
  org,
  project,
  variant = "brand",
  iconOnly = false,
}: {
  readonly org: string;
  readonly project: Project;
  readonly variant?: "brand" | "outline" | "ghost";
  readonly iconOnly?: boolean;
}) {
  const create = useCapability({ action: "unit.create", targets: { project: project.id } });
  if (!create.allowed) return null;
  if (iconOnly) {
    return (
      <Button
        aria-label="New server"
        variant={variant}
        size="icon-sm"
        className="size-9"
        onClick={() => navigate(paths.newServer(org, project.id))}
      >
        <Plus />
      </Button>
    );
  }
  return (
    <Button
      aria-label="New server"
      variant={variant}
      onClick={() => navigate(paths.newServer(org, project.id))}
    >
      <Plus />
      <span className={variant === "brand" ? "hidden min-[23rem]:inline" : undefined}>
        New server
      </span>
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
          <NewServerButton org={org} project={project} variant="outline" />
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

const LABELS: Readonly<Record<ProjectTab, string>> = {
  servers: "Servers",
  builds: "Builds",
  volumes: "Volumes",
  variables: "Variables",
  network: "Network",
  access: "Access",
  history: "Activity",
};

const SECONDARY = {
  variables: CodeXml,
  network: Globe,
  access: Users,
  history: Activity,
};

const secondary = (id: ProjectTab): id is keyof typeof SECONDARY => id in SECONDARY;

function Count({ children }: { readonly children: ReactNode }) {
  return <span className="text-xs text-muted-foreground tabular-nums">{children}</span>;
}

function OrgName({ org }: { readonly org: string }) {
  return useQuery(orgQuery(org)).data?.organisation.name ?? "Fleet";
}

function MobileProjectTitle({
  org,
  project,
  look,
  pinned,
  count,
  running,
  pickIcon,
  menu,
}: {
  readonly org: string;
  readonly project: Project;
  readonly look: Look;
  readonly pinned: boolean;
  readonly count: number | undefined;
  readonly running: number | undefined;
  readonly pickIcon: () => void;
  readonly menu: ReactNode;
}) {
  return (
    <div className="flex min-h-13 items-center gap-1.5 px-1.5 pt-1">
      <Link
        to={paths.home(org)}
        aria-label="Back to Fleet"
        className="inline-flex size-11 shrink-0 items-center justify-center rounded-lg text-muted-foreground focus-ring hover:bg-muted hover:text-foreground active:bg-accent"
      >
        <ChevronLeft aria-hidden className="size-5" />
      </Link>
      <button
        type="button"
        aria-label={`Change icon for ${project.name}`}
        onClick={pickIcon}
        className="shrink-0 rounded-lg focus-ring"
      >
        <ProjectIcon look={look} className="size-8 rounded-lg [&_svg]:size-4" />
      </button>
      <div className="min-w-0 flex-1 pl-0.5">
        <div className="flex min-w-0 items-center gap-2 text-2xs text-muted-foreground tabular-nums">
          <span className="truncate">
            <OrgName org={org} />
          </span>
          {count === undefined ? null : (
            <span className="shrink-0">
              {running} of {count} running
            </span>
          )}
        </div>
        <ScreenHeading className="flex items-center gap-1.5 text-base leading-5 font-semibold tracking-heading">
          <span className="truncate">{project.name}</span>
          {pinned ? (
            <Pin aria-label="Pinned" role="img" className="size-3 shrink-0 text-muted-foreground" />
          ) : null}
        </ScreenHeading>
      </div>
      <div className="flex shrink-0 items-center gap-0.5">
        <NewServerButton org={org} project={project} variant="ghost" iconOnly />
        {menu}
      </div>
    </div>
  );
}

function ProjectSections({
  tab,
  mobile,
  visible,
  counts,
  navigation,
}: {
  readonly tab: ProjectTab;
  readonly mobile: boolean;
  readonly visible: ReadonlyArray<ProjectTab>;
  readonly counts: Partial<Record<ProjectTab, number | undefined>>;
  readonly navigation: ReturnType<typeof useSectionNavigation<ProjectTab>>;
}) {
  const { select, moreOpen } = navigation;
  if (mobile) {
    const primary = visible.filter((id) => !secondary(id)).map((id) => ({ id, label: LABELS[id] }));
    return (
      <MobileSections
        label="Project sections"
        section={!moreOpen && secondary(tab) ? LABELS[tab] : undefined}
        items={[...primary, { id: "more" as const, label: "More" }]}
        value={moreOpen || secondary(tab) ? "more" : tab}
        onChange={select}
      />
    );
  }
  const tabItems = visible.map((id) => ({
    id,
    label: (
      <>
        {LABELS[id]}
        {counts[id] === undefined ? null : <Count>{counts[id]}</Count>}
      </>
    ),
  }));

  return <Tabs label="Project sections" items={tabItems} value={tab} onChange={select} />;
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
  const mobile = useIsMobile();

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
    access: () => <AccessTab org={org} scope={`project:${project.id}`} />,
    history: withUnits((each) => <History org={org} project={project} units={each} />),
  };
  const visible = visibleProjectTabs(gates);
  const navigation = useSectionNavigation(tab, mobile, (id) => paths.project(org, project.id, id));
  const { moreOpen, select } = navigation;
  const other = visible
    .filter(secondary)
    .map((id) => ({ id, label: LABELS[id], icon: SECONDARY[id] }));
  const picker = picking ? (
    <IconPicker
      project={project.id}
      name={project.name}
      look={look}
      onClose={() => setPicking(false)}
    />
  ) : null;
  const menu = (
    <ProjectMenu
      org={org}
      project={project}
      look={look}
      pinned={pinned}
      onTogglePin={() => togglePin(person, project.id)}
      onPickIcon={() => setPicking(true)}
      includeNewServer={false}
      trigger={
        <Button
          variant="ghost"
          size={mobile ? "icon-sm" : "icon"}
          className={mobile ? "size-10 text-muted-foreground" : undefined}
          aria-label={`Actions for ${project.name}`}
        />
      }
    />
  );
  const compactHeader = mobile ? (
    <header className="@container/header sticky top-0 z-20 shrink-0 bg-background/95 backdrop-blur">
      <MobileProjectTitle
        org={org}
        project={project}
        look={look}
        pinned={pinned}
        count={list?.length}
        running={running}
        pickIcon={() => setPicking(true)}
        menu={menu}
      />
      <ProjectSections tab={tab} mobile visible={visible} counts={counts} navigation={navigation} />
    </header>
  ) : null;
  return (
    <Page
      compactHeader={compactHeader}
      headerClassName="-mb-3 flex-row flex-wrap items-center justify-between gap-2"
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
      title={<span className="text-2xl tracking-tight">{project.name}</span>}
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
          {menu}
        </>
      }
    >
      {!mobile && (
        <ProjectSections
          tab={tab}
          mobile={mobile}
          visible={visible}
          counts={counts}
          navigation={navigation}
        />
      )}
      <div
        key={moreOpen ? "more" : tab}
        className={
          mobile
            ? "flex min-w-0 flex-1 animate-in flex-col gap-2 duration-200 fade-in motion-reduce:animate-none"
            : "contents"
        }
      >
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
      {picker}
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
  return (
    <Loaded query={snapshot} className="m-8">
      {({ project: loaded }) => <ProjectView org={org} project={loaded} tab={tab} />}
    </Loaded>
  );
}
