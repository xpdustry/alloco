import { Collapsible } from "@base-ui/react/collapsible";
import type { UseQueryResult } from "@tanstack/react-query";
import {
  ArrowRight,
  ChevronDown,
  ChevronRight,
  Folder,
  FolderPlus,
  Pin,
  Plus,
  TriangleAlert,
} from "lucide-react";
import { useRef, useState, type CSSProperties, type ReactNode } from "react";

import { AlertsBell } from "../alerts/AlertsBell.tsx";
import type { Schemas } from "../api/client.ts";
import { useSampleHistories } from "../api/events.ts";
import { answered, type RemoteData } from "../api/remote.ts";
import { Link } from "../navigation/Link.tsx";
import { paths } from "../navigation/router.ts";
import { togglePin } from "../pins/pins.ts";
import { lookOf, useLooks, type Look } from "../projects/look.ts";
import { ProjectIcon } from "../projects/ProjectIcon.tsx";
import { ProjectMenu } from "../projects/ProjectMenu.tsx";
import { cn } from "../ui/cn.ts";
import { followGrowth } from "../ui/followGrowth.ts";
import { Imprime } from "../ui/Imprime.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { ScreenHeading } from "../ui/Page.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { QuickFilter } from "../ui/QuickFilter.tsx";
import { Button } from "../ui/shadcn/button.tsx";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/shadcn/empty.tsx";
import { SidebarTrigger } from "../ui/shadcn/sidebar.tsx";
import { Skeleton } from "../ui/shadcn/skeleton.tsx";
import { StatusDot } from "../ui/StatusDot.tsx";
import { TOOLBAR_ICON } from "../ui/toolbar.ts";
import { usageValueTone } from "../ui/Usage.tsx";
import { cardOf } from "../units/card.ts";
import { liveOf, shareOf } from "../units/telemetry.ts";
import {
  isActive,
  isRunning,
  KindTile,
  needsAttention,
  StatePill,
  unitView,
} from "../units/UnitState.tsx";
import { type ShownProject, type StateFilter, stoppedOnPurpose } from "./fleetFilter.ts";
import { Highlight, SEGMENT, type Summary } from "./ProjectTile.tsx";
import { StateMenu } from "./StateMenu.tsx";

import "./mobileFleet.css";

type Unit = Schemas["Unit"];

const matchesOf = ({ summary, only }: ShownProject): ReadonlyArray<Unit> =>
  only === undefined ? [] : summary.units.filter((unit) => only.has(unit.id));

interface Incident {
  readonly unit: Unit;
  readonly project: Schemas["Project"];
  readonly tone: "danger" | "warn";
  readonly detail: string;
}

const incidentsOf = (summaries: ReadonlyArray<Summary>): ReadonlyArray<Incident> =>
  summaries
    .flatMap((summary) =>
      summary.units.flatMap((unit): ReadonlyArray<Incident> => {
        if (!needsAttention(unit)) return [];
        const view = unitView(unit);
        const cause = unit.runtime.cause?.trim();
        return [
          {
            unit,
            project: summary.project,
            tone: view.tone === "danger" ? "danger" : "warn",
            detail: cause !== undefined && cause !== "" ? cause : view.label,
          },
        ];
      }),
    )
    .toSorted((a, b) => Number(b.tone === "danger") - Number(a.tone === "danger"));

function BannerCounts({ summaries }: { readonly summaries: ReadonlyArray<Summary> }) {
  const failed = summaries.filter((summary) => summary.read === "failed").length;
  const loading = summaries.filter((summary) => summary.read === "loading").length;
  const units = summaries.flatMap((summary) => summary.units);
  const running = units.filter(isRunning).length;
  const issues = units.filter(needsAttention);
  const stopped = units.filter(stoppedOnPurpose).length;
  if (units.length === 0 && failed === 0 && loading === 0) return "No servers yet";
  return (
    <>
      {units.length > 0 ? (
        <span className="inline-flex items-center gap-1.5">
          <StatusDot tone={running > 0 ? "ok" : "idle"} className="size-1.5" />
          {running} of {units.length} running
        </span>
      ) : null}
      {issues.length > 0 ? (
        <span className="inline-flex items-center gap-1.5">
          <StatusDot
            tone={issues.some((unit) => unitView(unit).tone === "danger") ? "danger" : "warn"}
            className="size-1.5"
          />
          {issues.length} {issues.length === 1 ? "issue" : "issues"}
        </span>
      ) : stopped > 0 ? (
        <span className="inline-flex items-center gap-1.5">
          <StatusDot tone="idle" className="size-1.5" />
          {stopped} stopped
        </span>
      ) : null}
      {loading > 0 ? (
        <span className="text-foreground/75">
          {loading} {loading === 1 ? "project" : "projects"} still loading
        </span>
      ) : null}
      {failed > 0 ? (
        <span className="text-warning-foreground">
          {failed} {failed === 1 ? "project" : "projects"} failed to load
        </span>
      ) : null}
    </>
  );
}

const MAX_SHOWN_INCIDENTS = 2;

function IncidentStrip({
  org,
  incidents,
}: {
  readonly org: string;
  readonly incidents: ReadonlyArray<Incident>;
}) {
  const [showAll, setShowAll] = useState(false);
  const rest = incidents.slice(MAX_SHOWN_INCIDENTS);
  return (
    <Collapsible.Root open={incidents.length > 0}>
      <Collapsible.Panel render={<section aria-label="Incidents" />} className="collapsible-panel">
        {incidents.slice(0, MAX_SHOWN_INCIDENTS).map((incident) => (
          <IncidentRow key={incident.unit.id} org={org} incident={incident} />
        ))}
        {rest.length > 0 ? (
          <Collapsible.Root open={showAll} onOpenChange={setShowAll}>
            <Collapsible.Panel className="collapsible-panel">
              {rest.map((incident) => (
                <IncidentRow key={incident.unit.id} org={org} incident={incident} />
              ))}
            </Collapsible.Panel>
            <Collapsible.Trigger className="flex min-h-10 w-full items-center justify-center gap-1.5 border-b border-attention/25 bg-attention/8 px-4 text-xs font-medium text-attention focus-ring-inset active:bg-attention/15">
              {showAll
                ? "Show fewer incidents"
                : `Show ${rest.length} more ${rest.length === 1 ? "incident" : "incidents"}`}
            </Collapsible.Trigger>
          </Collapsible.Root>
        ) : null}
      </Collapsible.Panel>
    </Collapsible.Root>
  );
}

function IncidentRow({ org, incident }: { readonly org: string; readonly incident: Incident }) {
  return (
    <Link
      to={paths.server(org, incident.unit.id)}
      className={cn(
        "flex min-h-14 w-full items-center gap-3 border-b px-4 py-3 text-left focus-ring-inset transition-colors",
        incident.tone === "danger"
          ? "border-destructive/30 bg-destructive/12 text-destructive-foreground active:bg-destructive/20"
          : "border-attention/30 bg-attention/12 text-attention active:bg-attention/20",
      )}
    >
      <TriangleAlert aria-hidden className="size-4.5 shrink-0" />
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm">
          <span className="font-semibold">{incident.unit.name}</span>{" "}
          <span className="font-normal opacity-90">{incident.detail}</span>
        </div>
        <div className="mt-0.5 truncate text-xs text-foreground/75">{incident.project.name}</div>
      </div>
      <span className="shrink-0 text-xs font-medium">Inspect</span>
      <ChevronRight aria-hidden className="size-4 shrink-0" />
    </Link>
  );
}

interface Load {
  /** A share of the limit, or `undefined` before the first reading. */
  readonly cpu: number | undefined;
  readonly memory: number | undefined;
  /** Whether anything is up to take a reading from. */
  readonly active: boolean;
}

function Readings({ load }: { readonly load: Load }) {
  return (
    <div data-fleet-readings="" className="text-xs font-semibold tabular-nums">
      {(
        [
          ["CPU", load.cpu],
          ["RAM", load.memory],
        ] as const
      ).map(([label, part]) => (
        <div
          key={label}
          className={
            load.active && part !== undefined ? usageValueTone(part) : "text-muted-foreground"
          }
        >
          <small>{label}</small>{" "}
          {!load.active ? (
            "Off"
          ) : part === undefined ? (
            <>
              <span aria-hidden>–</span>
              <span className="sr-only">No reading yet</span>
            </>
          ) : (
            `${Math.round(part * 100)}%`
          )}
        </div>
      ))}
    </div>
  );
}

const loadOf = ({ pulse }: Summary): Load => ({
  active: pulse.active > 0,
  cpu: pulse.reporting > 0 ? shareOf(pulse.cpu) : undefined,
  memory: pulse.reporting > 0 ? shareOf(pulse.memory) : undefined,
});

function ProjectReadings({ summary }: { readonly summary: Summary }) {
  if (summary.read === "loading") return <Skeleton className="h-8 w-20 shrink-0" />;
  if (summary.units.length === 0) return null;
  return <Readings load={loadOf(summary)} />;
}

/** The line under a project's name: one segment per server, then how many run. */
function ProjectHealth({ summary, only }: ShownProject) {
  const { units, pulse } = summary;
  if (summary.read === "loading") {
    return (
      <div className="flex h-4 items-center">
        <span className="sr-only">Loading servers</span>
        <Skeleton className="h-1.5 w-22 rounded-full" />
      </div>
    );
  }
  // The banner under the row says what went wrong.
  if (summary.failure !== null) return null;
  if (units.length === 0) return <div className="text-2xs text-muted-foreground">No servers</div>;
  const issues = units.filter(needsAttention).length;
  return (
    <div className="flex items-center gap-2 text-2xs tabular-nums">
      <div aria-hidden className="flex h-1.5 max-w-22 min-w-0 flex-1 gap-0.5">
        {units.map((unit) => (
          <span
            key={unit.id}
            className={cn(
              "min-w-0 flex-1 rounded-full",
              SEGMENT[unitView(unit).tone],
              only !== undefined && !only.has(unit.id) && "opacity-20",
            )}
          />
        ))}
      </div>
      <span className={cn("shrink-0 whitespace-nowrap", issues > 0 && "text-attention")}>
        {pulse.reporting > 0 && pulse.reporting < pulse.active ? (
          `${pulse.reporting}/${pulse.active} reporting`
        ) : (
          <>
            <span className="sr-only">Running </span>
            {summary.running} / {units.length}
          </>
        )}
      </span>
      {issues > 0 ? (
        <span className="sr-only">
          {issues} {issues === 1 ? "issue" : "issues"}
        </span>
      ) : null}
    </div>
  );
}

function ProjectName({
  name,
  needle,
  pinned,
}: {
  readonly name: string;
  readonly needle: string;
  readonly pinned: boolean;
}) {
  return (
    <div className="flex min-w-0 items-center gap-1.5">
      <span className="truncate text-sm leading-tight font-semibold">
        <Highlight text={name} needle={needle} />
      </span>
      {pinned ? (
        <Pin aria-label="Pinned" role="img" className="size-3 shrink-0 text-muted-foreground" />
      ) : null}
    </div>
  );
}

const PROJECT_ICON = "size-9 rounded-xl ring-1 ring-current/15 ring-inset [&_svg]:size-5";

/** Each revealed row starts a moment after the one above it, up to a screenful. */
const followAt = (index: number): CSSProperties & Readonly<Record<"--follow", number>> => ({
  "--follow": Math.min(index, 8),
});

function FleetServer({
  org,
  unit,
  load,
  needle,
  index,
}: {
  readonly index: number;
  readonly org: string;
  readonly unit: Unit;
  readonly load: Load;
  readonly needle: string;
}) {
  const { tone, highlight } = cardOf(unit);
  const cause = needsAttention(unit) || tone === "busy" ? unit.runtime.cause?.trim() : undefined;
  return (
    <Link
      to={paths.server(org, unit.id)}
      className={cn(
        "flex min-h-12.5 follow-in items-center gap-2.5 px-4 py-1.5 focus-ring-inset active:bg-accent max-[23rem]:gap-1.5",
        highlight,
      )}
      style={followAt(index)}
    >
      <KindTile
        unit={unit}
        size="sm"
        className={cn(
          "mx-0.75 size-7.5 rounded-lg [&_svg]:size-4",
          tone === "idle" && "opacity-60 grayscale",
        )}
      />
      <div className="grid min-w-0 flex-1 justify-items-start gap-0.5">
        <div className="max-w-full truncate text-sm leading-tight font-semibold">
          <Highlight text={unit.name} needle={needle} />
        </div>
        <StatePill unit={unit} className="max-w-full gap-1 px-1.5 py-0 text-2xs" />
        {cause !== undefined && cause !== "" ? (
          <div className="max-w-full truncate text-xs text-muted-foreground">{cause}</div>
        ) : null}
      </div>
      <Readings load={load} />
      <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground" />
    </Link>
  );
}

interface ProjectProps extends ShownProject {
  readonly org: string;
  readonly needle: string;
  readonly look: Look;
  readonly pinned: boolean;
  readonly onTogglePin: () => void;
}

function Actions({ org, summary, look, pinned, onTogglePin }: ProjectProps) {
  return (
    <ProjectMenu
      org={org}
      project={summary.project}
      look={look}
      pinned={pinned}
      onTogglePin={onTogglePin}
      align="end"
      trigger={
        <Button
          variant="ghost"
          size="icon-sm"
          className="size-11 shrink-0 text-muted-foreground"
          aria-label={`Actions for ${summary.project.name}`}
        />
      }
    />
  );
}

function ProjectFailure({
  summary,
  className,
}: {
  readonly summary: Summary;
  readonly className: string;
}) {
  if (summary.failure === null) return null;
  return (
    <div className={className}>
      <ProblemBanner
        title="Could not load servers"
        error={summary.failure.error}
        onRetry={summary.failure.retry}
      />
    </div>
  );
}

function ProjectRow({
  expanded,
  onToggle,
  ...props
}: ProjectProps & { readonly expanded: boolean; readonly onToggle: () => void }) {
  const { org, summary, needle, only, look, pinned } = props;
  const { project, units } = summary;
  const row = useRef<HTMLLIElement>(null);
  const histories = useSampleHistories();
  return (
    <Collapsible.Root
      render={<li ref={row} />}
      open={expanded}
      onOpenChange={(open) => {
        onToggle();
        if (open && row.current !== null) followGrowth(row.current);
      }}
      className="min-w-0"
    >
      <div className={cn("transition-colors duration-200", expanded && "bg-card")}>
        <Collapsible.Trigger className="flex min-h-15.5 w-full min-w-0 items-center gap-2.5 px-4 py-1 text-left focus-ring-inset transition-colors active:bg-accent/40 max-[23rem]:gap-1.5">
          <ProjectIcon look={look} className={PROJECT_ICON} />
          <div className="grid min-w-0 flex-1 gap-1">
            <ProjectName name={project.name} needle={needle} pinned={pinned} />
            <ProjectHealth summary={summary} only={only} />
          </div>
          <ProjectReadings summary={summary} />
          <ChevronDown
            aria-hidden
            className={cn(
              "size-4 shrink-0 text-muted-foreground transition-transform duration-200 motion-reduce:transition-none",
              expanded && "rotate-180",
            )}
          />
        </Collapsible.Trigger>
        <ProjectFailure summary={summary} className="px-4 pb-3" />
      </div>
      <Collapsible.Panel
        id={`project-panel-${project.id}`}
        className="collapsible-panel bg-background"
      >
        <div className="divide-y divide-border/64 border-t">
          <div className="flex follow-in items-center pr-1.5" style={followAt(0)}>
            <Link
              to={paths.project(org, project.id)}
              className="flex min-h-11 min-w-0 flex-1 items-center gap-1.5 py-2.5 pr-2 pl-4 text-xs font-medium text-muted-foreground focus-ring-inset hover:text-foreground active:bg-accent"
            >
              <span className="truncate">Open {project.name}</span>
              <ArrowRight aria-hidden className="size-3.5 shrink-0" />
            </Link>
            <Actions {...props} />
          </div>
          {(only === undefined ? units : matchesOf(props)).map((unit, index) => {
            const { cpu, memory } = liveOf(unit, histories.get(unit.id));
            return (
              <FleetServer
                key={unit.id}
                org={org}
                unit={unit}
                load={{ cpu, memory, active: isActive(unit.observedState) }}
                needle={needle}
                index={index + 1}
              />
            );
          })}
        </div>
      </Collapsible.Panel>
    </Collapsible.Root>
  );
}

const GLASS =
  "size-10.5 shrink-0 rounded-full border border-white/20 bg-sidebar/78 text-foreground shadow-md backdrop-blur-xl backdrop-saturate-150";

function FleetHeader({
  name,
  bell,
  counts,
}: {
  readonly name: string | undefined;
  readonly bell: ReactNode;
  readonly counts: ReactNode;
}) {
  return (
    <Imprime className="border-b">
      <header data-fleet-mast="" className="flex min-h-22 items-center gap-3 max-[23rem]:gap-2">
        <SidebarTrigger className={cn(GLASS, "hover:bg-sidebar")} />
        <div className="min-w-0 flex-1">
          <ScreenHeading className="truncate">
            {name ?? (
              <>
                <span className="sr-only">Fleet</span>
                <Skeleton className="my-1 h-6 w-36 max-w-full bg-foreground/15" />
              </>
            )}
          </ScreenHeading>
          <div className="mt-1 flex min-h-4 flex-wrap items-center gap-x-3 gap-y-1 text-xs tabular-nums">
            {counts === undefined ? <Skeleton className="h-3 w-28 bg-foreground/15" /> : counts}
          </div>
        </div>
        <div className={cn(GLASS, "[&_button]:size-full [&_button]:rounded-full")}>{bell}</div>
      </header>
    </Imprime>
  );
}

const PLACEHOLDERS = [0, 1, 2, 3, 4, 5, 6];

/**
 * Everything below the header, the size it usually ends up. Whether servers need attention decides
 * where the rest starts, so nothing to read or press shows before that is known.
 */
function FleetPlaceholder() {
  return (
    <div role="status">
      <span className="sr-only">Loading servers…</span>
      <div className="flex min-h-14 items-center px-4">
        <Skeleton className="h-4 w-20" />
      </div>
      <div className="px-4 pb-3">
        <Skeleton className="h-10" />
      </div>
      <div className="divide-y divide-border/64 border-y">
        {PLACEHOLDERS.map((row) => (
          <div key={row} className="flex min-h-15.5 items-center gap-2.5 px-4">
            <Skeleton className="size-9 rounded-xl" />
            <div className="grid flex-1 gap-2">
              <Skeleton className={cn("h-3.5", row % 3 === 1 ? "w-28" : "w-20")} />
              <Skeleton className="h-1.5 w-22 rounded-full" />
            </div>
            <Skeleton className="h-8 w-20" />
          </div>
        ))}
      </div>
    </div>
  );
}

/** The same screen before there is an organisation to read it from. */
export function FleetLanding() {
  return (
    <div className="flex min-w-0 flex-1 flex-col pb-4">
      <FleetHeader name={undefined} bell={null} counts={undefined} />
      <FleetPlaceholder />
    </div>
  );
}

/** Mounted once the servers are known, so the one that needs attention starts open and stays put. */
function FleetProjects({
  org,
  shown,
  needle,
  filter,
  pins,
  person,
}: {
  readonly org: string;
  readonly shown: ReadonlyArray<ShownProject>;
  readonly needle: string;
  /** Identifies the search and state in force. */
  readonly filter: string;
  readonly pins: ReadonlyArray<string>;
  readonly person: string;
}) {
  const looks = useLooks();
  const [opened, setOpened] = useState<ReadonlySet<string>>(() => {
    const urgent = shown.find(({ summary }) => summary.units.some(needsAttention));
    return new Set(urgent === undefined ? [] : [urgent.summary.project.id]);
  });
  // A filter opens the projects it matched a server in. Closing one lasts until the filter changes.
  const [closed, setClosed] = useState<{ readonly filter: string; readonly ids: Set<string> }>({
    filter,
    ids: new Set(),
  });
  if (closed.filter !== filter) setClosed({ filter, ids: new Set() });
  if (shown.length === 0) return null;
  return (
    <ul className="divide-y divide-border/64 border-y border-border/64">
      {shown.map(({ summary, only }) => {
        const id = summary.project.id;
        const props = {
          org,
          summary,
          only,
          needle,
          look: lookOf(looks, id, summary.project.name),
          pinned: pins.includes(id),
          onTogglePin: () => togglePin(person, id),
        };
        const matched = only !== undefined;
        return (
          <ProjectRow
            key={id}
            {...props}
            expanded={matched ? !closed.ids.has(id) : opened.has(id)}
            onToggle={() => {
              if (matched)
                setClosed({ filter, ids: closed.ids.symmetricDifference(new Set([id])) });
              else setOpened(opened.symmetricDifference(new Set([id])));
            }}
          />
        );
      })}
    </ul>
  );
}

function FleetTools({
  query,
  onQueryChange,
  onOpenFirst,
  state,
  onStateChange,
}: {
  readonly query: string;
  readonly onQueryChange: (value: string) => void;
  readonly onOpenFirst: () => void;
  readonly state: StateFilter | null;
  readonly onStateChange: (state: StateFilter | null) => void;
}) {
  return (
    <div className="flex items-center gap-2 px-4 pb-3">
      <QuickFilter
        label="Filter projects and servers"
        placeholder="Project or server"
        className="h-10 min-w-0 flex-1 [&_button]:size-9"
        value={query}
        onChange={onQueryChange}
        onOpenFirst={onOpenFirst}
      />
      <StateMenu state={state} onStateChange={onStateChange} />
    </div>
  );
}

function NoMatches({
  query,
  state,
  onClear,
}: {
  readonly query: string;
  readonly state: StateFilter | null;
  readonly onClear: () => void;
}) {
  return (
    <div className="flex flex-col items-center gap-3 px-4 py-8 text-center">
      <p className="text-sm wrap-anywhere text-muted-foreground">
        {query === "" && state !== null ? (
          state.none
        ) : (
          <>
            No projects or servers match “{query}”{state === null ? null : ` under ${state.label}`}.
          </>
        )}
      </p>
      <Button variant="outline" className="h-10 px-4" onClick={onClear}>
        Clear filters
      </Button>
    </div>
  );
}

function NoProjects({
  canCreate,
  onCreate,
}: {
  readonly canCreate: boolean;
  readonly onCreate: () => void;
}) {
  return (
    <Empty className="px-4 py-10">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <Folder />
        </EmptyMedia>
        <EmptyTitle>No projects yet</EmptyTitle>
      </EmptyHeader>
      {canCreate ? (
        <Button variant="outline" onClick={onCreate}>
          <Plus />
          New project
        </Button>
      ) : null}
    </Empty>
  );
}

interface MobileFleetProps {
  readonly org: string;
  readonly orgName: string | undefined;
  readonly projects: UseQueryResult<{ readonly projects: ReadonlyArray<Schemas["Project"]> }>;
  readonly projectsRead: RemoteData<ReadonlyArray<Schemas["Project"]>>;
  /** Whether the servers are known, or have been waited for long enough. */
  readonly revealed: boolean;
  readonly all: ReadonlyArray<Summary>;
  readonly summaries: ReadonlyArray<Summary>;
  readonly shown: ReadonlyArray<ShownProject>;
  readonly state: StateFilter | null;
  readonly onStateChange: (state: StateFilter | null) => void;
  readonly query: string;
  readonly needle: string;
  readonly onQueryChange: (value: string) => void;
  readonly onOpenFirst: () => void;
  readonly pins: ReadonlyArray<string>;
  readonly person: string;
  readonly canCreateProject: boolean;
  readonly onCreateProject: () => void;
  readonly newServer: ReactNode;
}

function ProjectsSection({
  org,
  projects,
  projectsRead,
  summaries,
  shown: visible,
  state,
  onStateChange,
  query,
  needle,
  onQueryChange,
  onOpenFirst,
  pins,
  person,
  canCreateProject,
  onCreateProject,
  newServer,
}: Omit<MobileFleetProps, "orgName" | "revealed" | "all">) {
  const heading = useRef<HTMLHeadingElement>(null);
  return (
    <section className="flex min-w-0 flex-col" aria-label="Projects">
      <div className="flex min-h-14 items-center gap-1 pr-2.5 pl-4">
        <h2
          ref={heading}
          tabIndex={-1}
          className="mr-auto flex items-center gap-1.5 font-heading tracking-heading outline-none"
        >
          Projects
          {summaries.length > 0 ? (
            <span className="text-xs font-normal text-muted-foreground tabular-nums">
              {visible.length}
            </span>
          ) : null}
        </h2>
        {canCreateProject && projectsRead.state !== "empty" ? (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="New project"
            className={cn(TOOLBAR_ICON, "text-muted-foreground hover:text-foreground")}
            onClick={onCreateProject}
          >
            <FolderPlus />
          </Button>
        ) : null}
        {newServer}
      </div>

      {summaries.length > 0 ? (
        <FleetTools
          query={query}
          onQueryChange={onQueryChange}
          onOpenFirst={onOpenFirst}
          state={state}
          onStateChange={onStateChange}
        />
      ) : null}

      <Loaded query={projects} className="m-4">
        {() => (
          <>
            <FleetProjects
              key={org}
              org={org}
              shown={visible}
              needle={needle}
              filter={`${state?.label ?? ""}/${needle}`}
              pins={pins}
              person={person}
            />
            {visible.length > 0 ? null : summaries.length > 0 ? (
              <NoMatches
                query={query.trim()}
                state={state}
                onClear={() => {
                  onQueryChange("");
                  onStateChange(null);
                  heading.current?.focus();
                }}
              />
            ) : (
              <NoProjects canCreate={canCreateProject} onCreate={onCreateProject} />
            )}
          </>
        )}
      </Loaded>
    </section>
  );
}

export function MobileFleet({ orgName, revealed, all, ...section }: MobileFleetProps) {
  const { org, projectsRead } = section;
  // Coming back to a list already read shows it at once. Only a wait ends in a fade.
  const [waited] = useState(!revealed);
  if (!revealed && projectsRead.state !== "failed") {
    return (
      <div className="flex min-w-0 flex-1 flex-col pb-4">
        <FleetHeader name={orgName} bell={<AlertsBell org={org} />} counts={undefined} />
        <FleetPlaceholder />
      </div>
    );
  }
  return (
    <div className="flex min-w-0 flex-1 flex-col pb-4">
      <FleetHeader
        name={orgName}
        bell={<AlertsBell org={org} />}
        counts={answered(projectsRead) ? <BannerCounts summaries={all} /> : null}
      />
      <div className={cn(waited && "animate-in duration-300 fade-in motion-reduce:animate-none")}>
        <IncidentStrip key={org} org={org} incidents={incidentsOf(all)} />

        <ProjectsSection {...section} />
      </div>
    </div>
  );
}
