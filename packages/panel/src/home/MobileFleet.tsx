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
import { answered, type RemoteData } from "../api/remote.ts";
import { Link } from "../navigation/Link.tsx";
import { paths } from "../navigation/router.ts";
import { togglePin } from "../pins/pins.ts";
import { lookOf, useLooks, type Look } from "../projects/look.ts";
import { ProjectIcon } from "../projects/ProjectIcon.tsx";
import { ProjectMenu } from "../projects/ProjectMenu.tsx";
import { cn } from "../ui/cn.ts";
import { followGrowth } from "../ui/followGrowth.ts";
import { Loaded } from "../ui/Loaded.tsx";
import { ScreenHeading } from "../ui/Page.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { QuickFilter } from "../ui/QuickFilter.tsx";
import { Button } from "../ui/shadcn/button.tsx";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/shadcn/empty.tsx";
import { SidebarTrigger } from "../ui/shadcn/sidebar.tsx";
import { Skeleton } from "../ui/shadcn/skeleton.tsx";
import { STATUS_HIGHLIGHT, STATUS_TEXT, StatusDot } from "../ui/StatusDot.tsx";
import { Bar, usageValueTone } from "../ui/Usage.tsx";
import { KindTile, needsAttention, unitView } from "../units/UnitState.tsx";
import { Highlight, SEGMENT, type Summary } from "./ProjectTile.tsx";

type Unit = Schemas["Unit"];

export interface ShownProject {
  readonly summary: Summary;
  readonly only: ReadonlySet<string> | undefined;
}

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
  const total = summaries.reduce((sum, summary) => sum + summary.units.length, 0);
  const running = summaries.reduce((sum, summary) => sum + summary.running, 0);
  if (total === 0 && failed === 0 && loading === 0) return "No servers yet";
  return (
    <>
      {total > 0 ? (
        <span>
          {running} of {total} running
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

function MeterTrack({
  label,
  used,
  held,
  waiting,
}: {
  readonly label: string;
  readonly used: number;
  readonly held: number;
  /** Servers run but none has reported yet. */
  readonly waiting: boolean;
}) {
  const part = held > 0 ? used / held : 0;
  return (
    <div className="flex min-w-0 flex-col gap-1 text-xs tabular-nums">
      <div className="flex items-center justify-between gap-1">
        <span className="text-muted-foreground">{label}</span>
        <span className={cn("font-mono", usageValueTone(part))}>
          {waiting ? "–" : held > 0 ? `${Math.round(part * 100)}%` : "Off"}
        </span>
      </div>
      <Bar part={part} quiet className="h-1 bg-foreground/15" />
    </div>
  );
}

/** Each revealed row starts a moment after the one above it, up to a screenful. */
const followAt = (index: number): CSSProperties & Readonly<Record<"--follow", number>> => ({
  "--follow": Math.min(index, 8),
});

function FleetServer({
  org,
  unit,
  needle,
  index,
}: {
  readonly index: number;
  readonly org: string;
  readonly unit: Unit;
  readonly needle: string;
}) {
  const view = unitView(unit);
  const off = view.tone === "idle";
  const cause =
    needsAttention(unit) || view.tone === "busy" ? unit.runtime.cause?.trim() : undefined;
  return (
    <Link
      to={paths.server(org, unit.id)}
      className={cn(
        "flex min-h-13 follow-in items-center gap-3 py-2.5 pr-4 pl-6 focus-ring-inset active:bg-accent",
        STATUS_HIGHLIGHT[view.tone],
      )}
      style={followAt(index)}
    >
      <KindTile
        unit={unit}
        size="sm"
        className={cn("size-7.5 rounded-lg [&_svg]:size-4", off && "opacity-60 grayscale")}
      />
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm font-medium">
          <Highlight text={unit.name} needle={needle} />
        </div>
        {cause !== undefined && cause !== "" ? (
          <div className="truncate text-xs text-muted-foreground">{cause}</div>
        ) : null}
      </div>
      <span
        className={cn(
          "inline-flex shrink-0 items-center gap-1.5 text-xs font-medium whitespace-nowrap",
          STATUS_TEXT[view.tone],
        )}
      >
        <StatusDot tone={view.tone} className="size-1.5" />
        {view.label}
      </span>
      <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground" />
    </Link>
  );
}

function MobileProjectRow({
  org,
  summary,
  needle,
  only,
  look,
  pinned,
  expanded,
  onToggle,
  onTogglePin,
}: {
  readonly org: string;
  readonly summary: Summary;
  readonly needle: string;
  readonly only: ReadonlySet<string> | undefined;
  readonly look: Look;
  readonly pinned: boolean;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly onTogglePin: () => void;
}) {
  const { project, units, pulse } = summary;
  const attention = units.some(needsAttention);
  const panelId = `project-panel-${project.id}`;
  const row = useRef<HTMLDivElement>(null);
  const visibleUnits = only === undefined ? units : units.filter((unit) => only.has(unit.id));

  return (
    <Collapsible.Root
      ref={row}
      open={expanded}
      onOpenChange={(open) => {
        onToggle();
        if (open && row.current !== null) followGrowth(row.current);
      }}
      className="min-w-0"
    >
      <div className={cn("transition-colors duration-200", expanded && "bg-card")}>
        <div className="relative">
          <Collapsible.Trigger className="block w-full min-w-0 px-4 py-3 text-left focus-ring-inset transition-colors active:bg-accent/40">
            <div className="flex items-center gap-2.5 pr-9">
              <ProjectIcon look={look} className="size-8.5 rounded-lg [&_svg]:size-4.5" />
              <span className="min-w-0 flex-1 truncate text-base font-semibold tracking-heading">
                <Highlight text={project.name} needle={needle} />
              </span>
              {pinned ? (
                <Pin
                  aria-label="Pinned"
                  role="img"
                  className="size-3.5 shrink-0 text-muted-foreground"
                />
              ) : null}
              {pulse.reporting > 0 && pulse.reporting < pulse.active ? (
                <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                  {pulse.reporting}/{pulse.active} reporting
                </span>
              ) : units.length > 0 ? (
                <span
                  className={cn(
                    "shrink-0 font-mono text-xs tabular-nums",
                    attention ? "text-attention" : "text-muted-foreground",
                  )}
                >
                  {summary.running} / {units.length}
                </span>
              ) : null}
              <ChevronDown
                aria-hidden
                className={cn(
                  "size-4 shrink-0 text-muted-foreground transition-transform duration-200 motion-reduce:transition-none",
                  expanded && "rotate-180",
                )}
              />
            </div>
            <ProjectHealth summary={summary} only={only} />
          </Collapsible.Trigger>
          <ProjectMenu
            org={org}
            project={project}
            look={look}
            pinned={pinned}
            onTogglePin={onTogglePin}
            align="end"
            trigger={
              <Button
                variant="ghost"
                size="icon-sm"
                className="absolute top-2 right-1.5 size-11 text-muted-foreground"
                aria-label={`Actions for ${project.name}`}
              />
            }
          />
        </div>
        {summary.failure === null ? null : (
          <div className="px-4 pb-3">
            <ProblemBanner
              title="Could not load servers"
              error={summary.failure.error}
              onRetry={summary.failure.retry}
            />
          </div>
        )}
      </div>
      <Collapsible.Panel id={panelId} className="collapsible-panel bg-background">
        <div className="divide-y border-t">
          <Link
            to={paths.project(org, project.id)}
            style={followAt(0)}
            className="flex min-h-11 follow-in items-center justify-between gap-2 py-2.5 pr-4 pl-6 text-xs font-medium text-muted-foreground focus-ring-inset hover:text-foreground active:bg-accent"
          >
            <span className="truncate">Open {project.name}</span>
            <ArrowRight aria-hidden className="size-3.5 shrink-0" />
          </Link>
          {visibleUnits.map((unit, index) => (
            <FleetServer key={unit.id} org={org} unit={unit} needle={needle} index={index + 1} />
          ))}
        </div>
      </Collapsible.Panel>
    </Collapsible.Root>
  );
}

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
    <header className="border-b lake-header px-4 pt-3.5 pb-4">
      <div className="flex min-h-10 items-center gap-2">
        <SidebarTrigger className="-ml-1.5 size-10 shrink-0 rounded-lg bg-background/40 text-foreground backdrop-blur-xs hover:bg-background/60" />
        <ScreenHeading className="min-w-0 flex-1 truncate text-2xl font-bold tracking-tight text-shadow-background text-shadow-sm">
          {name ?? (
            <>
              <span className="sr-only">Home</span>
              <Skeleton className="my-1 h-6 w-36 bg-foreground/15" />
            </>
          )}
        </ScreenHeading>
        <div className="size-10 shrink-0 rounded-lg bg-background/45 backdrop-blur-xs">{bell}</div>
      </div>
      <div className="mt-1.5 flex min-h-5 flex-wrap items-center gap-x-3 gap-y-0.5 text-sm font-medium text-foreground/90 tabular-nums text-shadow-background text-shadow-sm">
        {counts === undefined ? <Skeleton className="h-3.5 w-28 bg-foreground/15" /> : counts}
      </div>
    </header>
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
      <div className="flex h-15 items-center px-4 pt-3 pb-2">
        <Skeleton className="h-4 w-20" />
      </div>
      <div className="px-4 pb-3">
        <Skeleton className="h-10" />
      </div>
      <div className="divide-y border-y">
        {PLACEHOLDERS.map((row) => (
          <div key={row} className="px-4 py-3">
            <div className="flex items-center gap-2.5">
              <Skeleton className="size-8.5 rounded-lg" />
              <Skeleton className={cn("h-4", row % 3 === 1 ? "w-32" : "w-24")} />
            </div>
            <HealthPlaceholder />
          </div>
        ))}
      </div>
    </div>
  );
}

/** The same screen before there is an organisation to read it from. */
export function FleetLanding() {
  return (
    <div className="flex min-w-0 flex-1 flex-col pb-8">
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
  pins,
  person,
}: {
  readonly org: string;
  readonly shown: ReadonlyArray<ShownProject>;
  readonly needle: string;
  readonly pins: ReadonlyArray<string>;
  readonly person: string;
}) {
  const looks = useLooks();
  const [opened, setOpened] = useState<ReadonlySet<string>>(() => {
    const urgent = shown.find(({ summary }) => summary.units.some(needsAttention));
    return new Set(urgent === undefined ? [] : [urgent.summary.project.id]);
  });
  // A search opens the projects it matched a server in. Closing one lasts until the search changes.
  const [closed, setClosed] = useState<{ readonly needle: string; readonly ids: Set<string> }>({
    needle,
    ids: new Set(),
  });
  if (closed.needle !== needle) setClosed({ needle, ids: new Set() });
  return (
    <div className="divide-y border-y empty:hidden">
      {shown.map(({ summary, only }) => {
        const id = summary.project.id;
        const matched = needle !== "" && only !== undefined;
        return (
          <MobileProjectRow
            key={id}
            org={org}
            summary={summary}
            needle={needle}
            only={only}
            look={lookOf(looks, id)}
            pinned={pins.includes(id)}
            expanded={matched ? !closed.ids.has(id) : opened.has(id)}
            onToggle={() => {
              if (matched)
                setClosed({ needle, ids: closed.ids.symmetricDifference(new Set([id])) });
              else setOpened(opened.symmetricDifference(new Set([id])));
            }}
            onTogglePin={() => togglePin(person, id)}
          />
        );
      })}
    </div>
  );
}

export function MobileFleet({
  org,
  orgName,
  projects,
  projectsRead,
  revealed,
  all,
  summaries,
  shown,
  query,
  needle,
  onQueryChange,
  onOpenFirst,
  pins,
  person,
  canCreateProject,
  onCreateProject,
  newServer,
}: {
  readonly org: string;
  readonly orgName: string | undefined;
  readonly projects: UseQueryResult<{ readonly projects: ReadonlyArray<Schemas["Project"]> }>;
  readonly projectsRead: RemoteData<ReadonlyArray<Schemas["Project"]>>;
  /** Whether the servers are known, or have been waited for long enough. */
  readonly revealed: boolean;
  readonly all: ReadonlyArray<Summary>;
  readonly summaries: ReadonlyArray<Summary>;
  readonly shown: ReadonlyArray<ShownProject>;
  readonly query: string;
  readonly needle: string;
  readonly onQueryChange: (value: string) => void;
  readonly onOpenFirst: () => void;
  readonly pins: ReadonlyArray<string>;
  readonly person: string;
  readonly canCreateProject: boolean;
  readonly onCreateProject: () => void;
  readonly newServer: ReactNode;
}) {
  // Coming back to a list already read shows it at once. Only a wait ends in a fade.
  const [waited] = useState(!revealed);
  if (!revealed && projectsRead.state !== "failed") {
    return (
      <div className="flex min-w-0 flex-1 flex-col pb-8">
        <FleetHeader name={orgName} bell={<AlertsBell org={org} />} counts={undefined} />
        <FleetPlaceholder />
      </div>
    );
  }
  return (
    <div className="flex min-w-0 flex-1 flex-col pb-8">
      <FleetHeader
        name={orgName}
        bell={<AlertsBell org={org} />}
        counts={answered(projectsRead) ? <BannerCounts summaries={all} /> : null}
      />
      <div className={cn(waited && "animate-in duration-300 fade-in motion-reduce:animate-none")}>
        <IncidentStrip key={org} org={org} incidents={incidentsOf(all)} />

        <section className="flex min-w-0 flex-col" aria-label="Projects">
          <div className="flex min-h-15 items-center gap-1.5 px-4 pt-3 pb-2">
            <h2 className="mr-auto flex items-center gap-2 text-base font-heading tracking-heading">
              Projects
              {summaries.length > 0 ? (
                <span className="text-xs font-normal text-muted-foreground tabular-nums">
                  {shown.length}
                </span>
              ) : null}
            </h2>
            {canCreateProject && projectsRead.state !== "empty" ? (
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="New project"
                className="size-10 text-muted-foreground hover:text-foreground"
                onClick={onCreateProject}
              >
                <FolderPlus />
              </Button>
            ) : null}
            {newServer}
          </div>

          {summaries.length > 0 ? (
            <div className="px-4 pb-3">
              <QuickFilter
                label="Filter projects and servers"
                className="h-10 [&_button]:size-9"
                value={query}
                onChange={onQueryChange}
                onOpenFirst={onOpenFirst}
              />
            </div>
          ) : null}

          <Loaded query={projects} className="m-4">
            {() => (
              <>
                <FleetProjects
                  key={org}
                  org={org}
                  shown={shown}
                  needle={needle}
                  pins={pins}
                  person={person}
                />
                {shown.length > 0 ? null : summaries.length > 0 ? (
                  <p className="px-4 py-8 text-center text-sm wrap-anywhere text-muted-foreground">
                    No projects or servers match “{query.trim()}”.
                  </p>
                ) : (
                  <Empty className="px-4 py-10">
                    <EmptyHeader>
                      <EmptyMedia variant="icon">
                        <Folder />
                      </EmptyMedia>
                      <EmptyTitle>No projects yet</EmptyTitle>
                    </EmptyHeader>
                    {canCreateProject ? (
                      <Button variant="outline" onClick={onCreateProject}>
                        <Plus />
                        New project
                      </Button>
                    ) : null}
                  </Empty>
                )}
              </>
            )}
          </Loaded>
        </section>
      </div>
    </div>
  );
}

const METERS = "mt-2 grid grid-cols-2 gap-4";

/** As tall as a project's health bar and meters. */
function HealthPlaceholder() {
  return (
    <>
      <Skeleton className="mt-2.5 h-1.5 rounded-full" />
      <div className={METERS}>
        <Skeleton className="h-6" />
        <Skeleton className="h-6" />
      </div>
    </>
  );
}

function ProjectHealth({ summary, only }: ShownProject) {
  const { units, pulse } = summary;
  const waiting = pulse.active > 0 && pulse.reporting === 0;
  return (
    <>
      {summary.read === "loading" ? (
        <HealthPlaceholder />
      ) : units.length > 0 ? (
        <>
          <div aria-hidden className="mt-2.5 flex gap-1">
            {units.map((unit) => {
              const view = unitView(unit);
              return (
                <span
                  key={unit.id}
                  className={cn(
                    "h-1.5 flex-1 rounded-full",
                    SEGMENT[view.tone],
                    only !== undefined && !only.has(unit.id) && "opacity-20",
                  )}
                />
              );
            })}
          </div>
          <div className={METERS}>
            <MeterTrack label="CPU" {...pulse.cpu} waiting={waiting} />
            <MeterTrack label="Memory" {...pulse.memory} waiting={waiting} />
          </div>
        </>
      ) : summary.failure === null ? (
        <p className="mt-1.5 text-xs text-muted-foreground">No servers</p>
      ) : null}
    </>
  );
}
