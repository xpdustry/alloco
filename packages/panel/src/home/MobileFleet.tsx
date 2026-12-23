import type { UseQueryResult } from "@tanstack/react-query";
import { ChevronRight, Folder, Pin, Plus, TriangleAlert } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";

import type { Schemas } from "../api/client.ts";
import { useSampleHistory } from "../api/events.ts";
import { type RemoteData } from "../api/remote.ts";
import { Link } from "../navigation/Link.tsx";
import { paths } from "../navigation/router.ts";
import { lookOf, type Look } from "../projects/look.ts";
import { ProjectIcon } from "../projects/ProjectIcon.tsx";
import { ProjectMenu } from "../projects/ProjectMenu.tsx";
import { Card } from "../ui/Card.tsx";
import { cn } from "../ui/cn.ts";
import { countOf } from "../ui/count.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { GroupHead } from "../ui/Group.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { QuickFilter } from "../ui/QuickFilter.tsx";
import { PendingHeader } from "../ui/ScreenHeader.tsx";
import { Button } from "../ui/shadcn/button.tsx";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/shadcn/empty.tsx";
import { Skeleton } from "../ui/shadcn/skeleton.tsx";
import { StatusDot } from "../ui/StatusDot.tsx";
import { cardOf } from "../units/card.ts";
import { MobileReadings, type Load } from "../units/MobileReadings.tsx";
import { liveOf, shareOf, type ProjectPulse } from "../units/telemetry.ts";
import {
  isActive,
  isRunning,
  KindTile,
  needsAttention,
  StatePill,
  unitView,
} from "../units/UnitState.tsx";
import { type ShownProject, type StateFilter, stoppedOnPurpose } from "./fleetFilter.ts";
import { Highlight, SEGMENT, useProjectPulse, type Summary } from "./ProjectTile.tsx";
import { StateMenu } from "./StateMenu.tsx";

type Unit = Schemas["Unit"];

/** The servers to list under a project: the filter's, or the search's own when it named the project too. */
const matchesOf = ({ summary, only }: ShownProject, needle: string): ReadonlyArray<Unit> => {
  if (only !== undefined) return summary.units.filter((unit) => only.has(unit.id));
  if (needle === "") return [];
  return summary.units.filter((unit) => unit.name.toLowerCase().includes(needle));
};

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
  // The total only when the counts shown leave some servers out, building or stopped among issues.
  const shown = running + (issues.length > 0 ? issues.length : stopped);
  const of = shown < units.length ? ` of ${units.length}` : "";
  if (units.length === 0 && failed === 0 && loading === 0) return "No servers yet";
  return (
    <>
      {units.length > 0 ? (
        <span className="inline-flex items-center gap-1.5">
          <StatusDot tone={running > 0 ? "ok" : "idle"} className="size-1.5" />
          {running}
          {of} running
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
    <Disclosure.Root open={incidents.length > 0}>
      <Disclosure.Panel render={<section aria-label="Incidents" />} className="mb-5">
        <Card>
          {incidents.slice(0, MAX_SHOWN_INCIDENTS).map((incident) => (
            <IncidentRow key={incident.unit.id} org={org} incident={incident} />
          ))}
          {rest.length > 0 ? (
            <Disclosure.Root open={showAll} onOpenChange={setShowAll}>
              <Disclosure.Panel>
                {rest.map((incident) => (
                  <IncidentRow key={incident.unit.id} org={org} incident={incident} />
                ))}
              </Disclosure.Panel>
              <Disclosure.Trigger className="flex min-h-10 w-full items-center justify-center gap-1.5 border-t border-attention/25 bg-attention/8 px-4 text-xs font-medium text-attention focus-ring-inset active:bg-attention/15">
                {showAll
                  ? "Show fewer incidents"
                  : `Show ${rest.length} more ${rest.length === 1 ? "incident" : "incidents"}`}
              </Disclosure.Trigger>
            </Disclosure.Root>
          ) : null}
        </Card>
      </Disclosure.Panel>
    </Disclosure.Root>
  );
}

function IncidentRow({ org, incident }: { readonly org: string; readonly incident: Incident }) {
  return (
    <Link
      to={paths.server(org, incident.unit.id)}
      className={cn(
        "flex min-h-14 w-full items-center gap-3 px-4 py-3 text-left focus-ring-inset transition-colors not-last:border-b",
        incident.tone === "danger"
          ? "border-destructive-border bg-destructive-surface text-destructive-foreground active:bg-destructive/20"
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

const loadOf = (pulse: ProjectPulse): Load => ({
  active: pulse.active > 0,
  cpu: pulse.reporting > 0 ? shareOf(pulse.cpu) : undefined,
  memory: pulse.reporting > 0 ? shareOf(pulse.memory) : undefined,
});

function ProjectReadings({ summary }: { readonly summary: Summary }) {
  const pulse = useProjectPulse(summary.units);
  if (summary.read === "loading") return <Skeleton className="h-8 w-20 shrink-0" />;
  if (summary.units.length === 0) return null;
  return <MobileReadings {...loadOf(pulse)} />;
}

function ProjectReportingCount({
  summary,
  issues,
}: {
  readonly summary: Summary;
  readonly issues: number;
}) {
  const pulse = useProjectPulse(summary.units);
  return (
    <span className={cn("shrink-0 whitespace-nowrap", issues > 0 && "text-attention")}>
      {pulse.reporting > 0 && pulse.reporting < pulse.active ? (
        `${pulse.reporting}/${pulse.active} reporting`
      ) : (
        <>
          <span className="sr-only">Running </span>
          {summary.running} / {summary.units.length}
        </>
      )}
    </span>
  );
}

/** The line under a project's name: one segment per server, then how many run. */
function ProjectHealth({ summary, only }: ShownProject) {
  const { units } = summary;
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
        {units.map((unit) => {
          const { tone } = unitView(unit);
          return (
            <span
              key={unit.id}
              data-health={tone}
              className={cn(
                "min-w-0 flex-1 rounded-full",
                SEGMENT[tone],
                only !== undefined && !only.has(unit.id) && "opacity-20",
              )}
            />
          );
        })}
      </div>
      <ProjectReportingCount summary={summary} issues={issues} />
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

function FleetServer({
  org,
  unit,
  needle,
}: {
  readonly org: string;
  readonly unit: Unit;
  readonly needle: string;
}) {
  const { cpu, memory } = liveOf(unit, useSampleHistory(unit.id));
  const load: Load = { cpu, memory, active: isActive(unit.observedState) };
  const { tone, highlight } = cardOf(unit);
  const cause = needsAttention(unit) || tone === "busy" ? unit.runtime.cause?.trim() : undefined;
  return (
    <Link
      to={paths.server(org, unit.id)}
      className={cn(
        "flex min-h-12.5 items-center gap-2.5 px-4 py-1.5 focus-ring-inset active:bg-accent max-[23rem]:gap-1.5",
        highlight,
      )}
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
        <StatePill unit={unit} size="row" />
        {cause !== undefined && cause !== "" ? (
          <div className="max-w-full truncate text-xs text-muted-foreground">{cause}</div>
        ) : null}
      </div>
      <MobileReadings {...load} />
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

function Actions({ org, summary, pinned, onTogglePin }: ProjectProps) {
  return (
    <ProjectMenu
      org={org}
      project={summary.project}
      pinned={pinned}
      onTogglePin={onTogglePin}
      align="end"
      trigger={
        <Button
          variant="ghost"
          size="icon-lg"
          className="text-muted-foreground"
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

/** One tap opens the project. A search or a state filter lists the servers it matched underneath. */
function ProjectRow(props: ProjectProps) {
  const { org, summary, needle, only, look, pinned } = props;
  const { project } = summary;
  const matches = matchesOf(props, needle);
  return (
    <li className="min-w-0">
      <div className="flex items-center pr-1.5">
        <Link
          to={paths.project(org, project.id)}
          className="flex min-h-15.5 min-w-0 flex-1 items-center gap-2.5 py-1 pr-1 pl-4 focus-ring-inset transition-colors active:bg-accent/40 max-[23rem]:gap-1.5"
        >
          <ProjectIcon look={look} className={PROJECT_ICON} />
          <div className="grid min-w-0 flex-1 gap-1">
            <ProjectName name={project.name} needle={needle} pinned={pinned} />
            <ProjectHealth summary={summary} only={only} />
          </div>
          <ProjectReadings summary={summary} />
        </Link>
        <Actions {...props} />
      </div>
      <ProjectFailure summary={summary} className="px-4 pb-3" />
      {matches.length === 0 ? null : (
        <ul
          aria-label={`Matches in ${project.name}`}
          className="divide-y divide-border/64 border-t border-border/64"
        >
          {matches.map((unit) => (
            <li key={unit.id}>
              <FleetServer org={org} unit={unit} needle={needle} />
            </li>
          ))}
        </ul>
      )}
    </li>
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
      <div className="flex min-h-11 items-center">
        <Skeleton className="h-4 w-20" />
      </div>
      <Skeleton className="mt-2 mb-3 h-11" />
      <Card className="divide-y divide-border/64">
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
      </Card>
    </div>
  );
}

/** The same screen before there is an organisation to read it from. */
export function FleetLanding() {
  return (
    <>
      <PendingHeader artwork={undefined} meta={<FleetCounts summaries={undefined} />} />
      <FleetPlaceholder />
    </>
  );
}

function FleetProjects({
  org,
  shown,
  needle,
  pins,
  onTogglePin,
}: {
  readonly org: string;
  readonly shown: ReadonlyArray<ShownProject>;
  readonly needle: string;
  readonly pins: ReadonlyArray<string>;
  readonly onTogglePin: (project: string) => void;
}) {
  if (shown.length === 0) return null;
  return (
    <Card>
      <ul className="divide-y divide-border/64">
        {shown.map(({ summary, only }) => (
          <ProjectRow
            key={summary.project.id}
            org={org}
            summary={summary}
            only={only}
            needle={needle}
            look={lookOf(summary.project)}
            pinned={pins.includes(summary.project.id)}
            onTogglePin={() => onTogglePin(summary.project.id)}
          />
        ))}
      </ul>
    </Card>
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
      <Button variant="outline" className="px-4" onClick={onClear}>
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
  readonly onTogglePin: (project: string) => void;
  readonly canCreateProject: boolean;
  readonly onCreateProject: () => void;
  readonly actions: ReactNode;
}

function ProjectsSection({
  org,
  projects,
  summaries,
  shown: visible,
  state,
  onStateChange,
  query,
  needle,
  onQueryChange,
  onOpenFirst,
  pins,
  onTogglePin,
  canCreateProject,
  onCreateProject,
  actions,
}: Omit<MobileFleetProps, "revealed" | "all">) {
  const heading = useRef<HTMLHeadingElement>(null);
  return (
    <section className="@container/group flex min-w-0 flex-col gap-3" aria-label="Projects">
      <GroupHead
        heading={{ ref: heading, tabIndex: -1 }}
        icon="folder"
        title="Projects"
        count={summaries.length === 0 ? undefined : countOf(visible.length, summaries.length)}
        toolbar={
          summaries.length === 0 ? null : (
            <>
              <QuickFilter
                label="Filter projects and servers"
                placeholder="Project or server"
                value={query}
                onChange={onQueryChange}
                onOpenFirst={onOpenFirst}
              />
              <StateMenu state={state} onStateChange={onStateChange} />
            </>
          )
        }
        actions={actions}
      />
      <Loaded query={projects}>
        {() => (
          <>
            <FleetProjects
              key={org}
              org={org}
              shown={visible}
              needle={needle}
              pins={pins}
              onTogglePin={onTogglePin}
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

/** The line under the organisation's name, or its place while the servers load. */
export function FleetCounts({
  summaries,
}: {
  readonly summaries: ReadonlyArray<Summary> | undefined;
}) {
  return summaries === undefined ? (
    <Skeleton className="h-3 w-28 bg-foreground/15" />
  ) : (
    <BannerCounts summaries={summaries} />
  );
}

export function MobileFleet({ revealed, all, ...section }: MobileFleetProps) {
  const { org, projectsRead } = section;
  // Coming back to a list already read shows it at once. Only a wait ends in a fade.
  const [waited] = useState(!revealed);
  if (!revealed && projectsRead.state !== "failed") return <FleetPlaceholder />;
  return (
    <div className={cn(waited && "animate-in duration-300 fade-in motion-reduce:animate-none")}>
      <IncidentStrip key={org} org={org} incidents={incidentsOf(all)} />

      <ProjectsSection {...section} />
    </div>
  );
}
