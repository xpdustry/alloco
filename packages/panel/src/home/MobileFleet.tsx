import type { UseQueryResult } from "@tanstack/react-query";
import {
  ArrowRight,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Folder,
  FolderPlus,
  Pin,
  Plus,
  TriangleAlert,
} from "lucide-react";
import { useState, type ReactNode } from "react";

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
import { Loaded } from "../ui/Loaded.tsx";
import { ScreenHeading } from "../ui/Page.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { QuickFilter } from "../ui/QuickFilter.tsx";
import { Button } from "../ui/shadcn/button.tsx";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/shadcn/empty.tsx";
import { SidebarTrigger } from "../ui/shadcn/sidebar.tsx";
import { Spinner } from "../ui/shadcn/spinner.tsx";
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
  const reads = Map.groupBy(summaries, (summary) => summary.read);
  if (reads.has("loading")) return "Loading servers…";
  const failed = reads.get("failed")?.length ?? 0;
  const total = summaries.reduce((sum, summary) => sum + summary.units.length, 0);
  const running = summaries.reduce((sum, summary) => sum + summary.running, 0);
  if (total === 0 && failed === 0) return "No servers yet";
  return (
    <>
      {total > 0 ? (
        <span>
          {running} of {total} running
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
  if (incidents.length === 0) return null;
  const visible = showAll ? incidents : incidents.slice(0, MAX_SHOWN_INCIDENTS);
  const hidden = incidents.length - visible.length;
  return (
    <section aria-label="Incidents">
      {visible.map((incident) => (
        <Link
          key={incident.unit.id}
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
            <div className="mt-0.5 truncate text-xs text-foreground/75">
              {incident.project.name}
            </div>
          </div>
          <span className="shrink-0 text-xs font-medium">Inspect</span>
          <ChevronRight aria-hidden className="size-4 shrink-0" />
        </Link>
      ))}
      {incidents.length > MAX_SHOWN_INCIDENTS ? (
        <button
          type="button"
          onClick={() => setShowAll((open) => !open)}
          className="flex min-h-10 w-full items-center justify-center gap-1.5 border-b border-attention/25 bg-attention/8 px-4 text-xs font-medium text-attention focus-ring-inset active:bg-attention/15"
        >
          {showAll
            ? "Show fewer incidents"
            : `Show ${hidden} more ${hidden === 1 ? "incident" : "incidents"}`}
        </button>
      ) : null}
    </section>
  );
}

function MeterTrack({
  label,
  used,
  held,
}: {
  readonly label: string;
  readonly used: number;
  readonly held: number;
}) {
  const part = held > 0 ? used / held : 0;
  return (
    <div className="flex min-w-0 flex-col gap-1 text-xs tabular-nums">
      <div className="flex items-center justify-between gap-1">
        <span className="text-muted-foreground">{label}</span>
        <span className={cn("font-mono", usageValueTone(part))}>
          {held > 0 ? `${Math.round(part * 100)}%` : "Off"}
        </span>
      </div>
      <Bar part={part} quiet className="h-1 bg-foreground/15" />
    </div>
  );
}

function FleetServer({
  org,
  unit,
  needle,
}: {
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
        "flex min-h-13 items-center gap-3 py-2.5 pr-4 pl-6 focus-ring-inset active:bg-accent",
        STATUS_HIGHLIGHT[view.tone],
      )}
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
  const visibleUnits = only === undefined ? units : units.filter((unit) => only.has(unit.id));

  return (
    <div className="min-w-0">
      <div className={cn("transition-colors", expanded && "bg-card")}>
        <div className="flex items-start gap-1 pr-2">
          <button
            type="button"
            aria-expanded={expanded}
            aria-controls={expanded ? panelId : undefined}
            onClick={onToggle}
            className="min-w-0 flex-1 py-3 pr-1 pl-4 text-left focus-ring-inset active:bg-accent/40"
          >
            <div className="flex items-center gap-2.5">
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
              {expanded ? (
                <ChevronUp aria-hidden className="size-4 shrink-0 text-muted-foreground" />
              ) : (
                <ChevronDown aria-hidden className="size-4 shrink-0 text-muted-foreground" />
              )}
            </div>
            <ProjectHealth summary={summary} only={only} />
          </button>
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
                className="mt-2.5 size-9 shrink-0 text-muted-foreground"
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
      {expanded ? (
        <div id={panelId} className="divide-y border-t bg-background">
          <Link
            to={paths.project(org, project.id)}
            className="flex min-h-11 items-center justify-between gap-2 py-2.5 pr-4 pl-6 text-xs font-medium text-muted-foreground focus-ring-inset hover:text-foreground active:bg-accent"
          >
            <span className="truncate">Open {project.name}</span>
            <ArrowRight aria-hidden className="size-3.5 shrink-0" />
          </Link>
          {visibleUnits.map((unit) => (
            <FleetServer key={unit.id} org={org} unit={unit} needle={needle} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

export function MobileFleet({
  org,
  orgName,
  projects,
  projectsRead,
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
  readonly orgName: string;
  readonly projects: UseQueryResult<{ readonly projects: ReadonlyArray<Schemas["Project"]> }>;
  readonly projectsRead: RemoteData<ReadonlyArray<Schemas["Project"]>>;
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
  const looks = useLooks();
  const [expandedId, setExpandedId] = useState<string | null | undefined>(undefined);
  const [collapsedMatches, setCollapsedMatches] = useState<ReadonlySet<string>>(new Set());
  const incidents = incidentsOf(all);
  const defaultExpanded =
    shown.find(({ summary }) => summary.units.some(needsAttention))?.summary.project.id ?? null;
  const activeExpanded = expandedId === undefined ? defaultExpanded : expandedId;

  return (
    <div className="flex min-w-0 flex-1 flex-col pb-8">
      <header className="border-b lake-header px-4 pt-3.5 pb-4">
        <div className="flex items-center gap-2">
          <SidebarTrigger className="-ml-1.5 size-10 shrink-0 rounded-lg bg-background/40 text-foreground backdrop-blur-xs hover:bg-background/60" />
          <ScreenHeading className="min-w-0 flex-1 truncate text-2xl font-bold tracking-tight text-shadow-background text-shadow-sm">
            {orgName}
          </ScreenHeading>
          <div className="shrink-0 rounded-lg bg-background/45 backdrop-blur-xs">
            <AlertsBell org={org} />
          </div>
        </div>
        {answered(projectsRead) ? (
          <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-sm font-medium text-foreground/90 tabular-nums text-shadow-background text-shadow-sm">
            <BannerCounts summaries={all} />
          </div>
        ) : null}
      </header>

      <IncidentStrip org={org} incidents={incidents} />

      <section className="flex min-w-0 flex-col" aria-label="Projects">
        <div className="flex items-center gap-1.5 px-4 pt-3 pb-2">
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
              onChange={(value) => {
                setCollapsedMatches(new Set());
                onQueryChange(value);
              }}
              onOpenFirst={onOpenFirst}
            />
          </div>
        ) : null}

        <Loaded query={projects} className="m-4">
          {() =>
            shown.length > 0 ? (
              <div className="divide-y border-y">
                {shown.map(({ summary, only }) => {
                  const id = summary.project.id;
                  const matched = needle !== "" && only !== undefined;
                  const expanded = matched ? !collapsedMatches.has(id) : activeExpanded === id;
                  const toggle = () => {
                    if (!matched) return setExpandedId(expanded ? null : id);
                    const next = new Set(collapsedMatches);
                    if (expanded) next.add(id);
                    else next.delete(id);
                    setCollapsedMatches(next);
                  };
                  return (
                    <MobileProjectRow
                      key={id}
                      org={org}
                      summary={summary}
                      needle={needle}
                      only={only}
                      look={lookOf(looks, id)}
                      pinned={pins.includes(id)}
                      expanded={expanded}
                      onToggle={toggle}
                      onTogglePin={() => togglePin(person, id)}
                    />
                  );
                })}
              </div>
            ) : summaries.length > 0 ? (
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
            )
          }
        </Loaded>
      </section>
    </div>
  );
}

function ProjectHealth({ summary, only }: ShownProject) {
  const { units, pulse } = summary;
  return (
    <>
      {summary.read === "loading" ? (
        <div className="mt-2.5 flex items-center gap-2 text-xs text-muted-foreground">
          <Spinner className="size-3.5" />
          Loading servers…
        </div>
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
          {pulse.active > 0 && pulse.reporting === 0 ? (
            <p className="mt-2 text-xs text-muted-foreground">Waiting for metrics…</p>
          ) : (
            <div className="mt-2 grid grid-cols-2 gap-4">
              <MeterTrack label="CPU" used={pulse.cpu.used} held={pulse.cpu.held} />
              <MeterTrack label="Memory" used={pulse.memory.used} held={pulse.memory.held} />
            </div>
          )}
        </>
      ) : summary.failure === null ? (
        <p className="mt-1.5 text-xs text-muted-foreground">No servers</p>
      ) : null}
    </>
  );
}
