import { useQuery } from "@tanstack/react-query";
import { FolderPlus, LayoutGrid, List, Plus, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useCapabilities, useCapability } from "../api/capabilities.ts";
import { orgQuery, orgsQuery } from "../api/catalog.ts";
import { useSampleHistories } from "../api/events.ts";
import { answered } from "../api/remote.ts";
import { useMe } from "../navigation/me.ts";
import { navigate, paths } from "../navigation/router.ts";
import { pinnedFirst, togglePin, usePins } from "../pins/pins.ts";
import { lookOf, useLooks } from "../projects/look.ts";
import { useOrgUnits, type ProjectUnits } from "../projects/orgUnits.ts";
import { NewProjectDialog } from "../projects/ProjectDialogs.tsx";
import { ProjectGlyph } from "../projects/ProjectIcon.tsx";
import { Card } from "../ui/Card.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Imprime } from "../ui/Imprime.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { ScreenHeading } from "../ui/Page.tsx";
import { QuickFilter } from "../ui/QuickFilter.tsx";
import { Button } from "../ui/shadcn/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "../ui/shadcn/dropdown-menu.tsx";
import { useIsMobile } from "../ui/shadcn/sidebar.tsx";
import { StatusDot, type DotTone } from "../ui/StatusDot.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { unitView } from "../units/UnitState.tsx";
import { type ShownProject, type StateFilter, narrow } from "./fleetFilter.ts";
import { MobileFleet } from "./MobileFleet.tsx";
import { ProjectRow, ProjectTile, summarise, type Summary } from "./ProjectTile.tsx";
import { StateMenu } from "./StateMenu.tsx";

const LAYOUTS = [
  { id: "cards", title: "Card view", Icon: LayoutGrid },
  { id: "list", title: "List view", Icon: List },
] as const;
type Layout = (typeof LAYOUTS)[number]["id"];

const VIEW_KEY = "alloco:desktop-fleet-view";

const storedLayout = (): Layout => {
  try {
    return globalThis.localStorage.getItem(VIEW_KEY) === "list" ? "list" : "cards";
  } catch {
    return "cards";
  }
};

const useDesktopLayout = () => {
  const [layout, setLayout] = useState<Layout>(storedLayout);
  const select = (next: Layout) => {
    setLayout(next);
    try {
      globalThis.localStorage.setItem(VIEW_KEY, next);
    } catch {}
  };
  return [layout, select] as const;
};

const TONE_ORDER: Readonly<Record<DotTone, number>> = {
  ok: 0,
  danger: 1,
  warn: 2,
  busy: 3,
  idle: 4,
};

function ServerCounts({ summaries }: { readonly summaries: ReadonlyArray<Summary> }) {
  if (summaries.some((summary) => summary.read === "loading")) return "Loading servers…";
  const failed = summaries.filter((summary) => summary.read === "failed").length;
  const counts = Map.groupBy(summaries.flatMap((summary) => summary.units).map(unitView), (view) =>
    view.label.toLowerCase(),
  );
  if (counts.size === 0 && failed === 0) return "No servers yet";
  return (
    <>
      {failed > 0 ? (
        <span className="text-warning-foreground">
          {failed} {failed === 1 ? "project" : "projects"} failed to load
        </span>
      ) : null}
      {[...counts]
        .toSorted(
          ([, a], [, b]) => TONE_ORDER[a[0]?.tone ?? "idle"] - TONE_ORDER[b[0]?.tone ?? "idle"],
        )
        .map(([state, units]) => (
          <span key={state} className="inline-flex items-center gap-1.5">
            <StatusDot tone={units[0]?.tone ?? "idle"} className="size-1.5" />
            {units.length}{" "}
            {state === "unexpected stop" && units.length > 1 ? "unexpected stops" : state}
          </span>
        ))}
    </>
  );
}

const filter = (summaries: ReadonlyArray<Summary>, needle: string): ReadonlyArray<ShownProject> => {
  if (needle === "") return summaries.map((summary) => ({ summary, only: undefined }));
  return summaries.flatMap((summary): ReadonlyArray<ShownProject> => {
    if (summary.project.name.toLowerCase().includes(needle)) return [{ summary, only: undefined }];
    const hits = summary.units.filter((unit) => unit.name.toLowerCase().includes(needle));
    return hits.length > 0 ? [{ summary, only: new Set(hits.map((unit) => unit.id)) }] : [];
  });
};

/** With no project yet, New server starts by naming one, so a first server is one click away. */
function FirstServer({ org, compact }: { readonly org: string; readonly compact: boolean }) {
  const gate = useCapability({ action: "project.create", targets: { org } });
  const [naming, setNaming] = useState(false);
  if (!gate.allowed) return null;
  return (
    <>
      <Button
        variant="brand"
        size={compact ? "toolbar" : "default"}
        onClick={() => setNaming(true)}
      >
        <Plus />
        New server
      </Button>
      {naming ? <NewProjectDialog org={org} forServer onClose={() => setNaming(false)} /> : null}
    </>
  );
}

function NewServer({
  org,
  allowed,
  first,
  compact = false,
}: {
  readonly org: string;
  /** The projects this person may create a server in. */
  readonly allowed: ReadonlyArray<ProjectUnits>;
  /** Whether there is no project yet to put a server in. */
  readonly first: boolean;
  readonly compact?: boolean;
}) {
  const looks = useLooks();
  const [only] = allowed;
  if (first) return <FirstServer org={org} compact={compact} />;
  if (only === undefined) return null;
  const triggerProps = compact
    ? ({
        variant: "ghost",
        size: "toolbar",
        className: "text-muted-foreground hover:text-foreground",
      } as const)
    : ({ variant: "brand" } as const);
  if (allowed.length === 1) {
    return (
      <Button {...triggerProps} onClick={() => navigate(paths.newServer(org, only.project.id))}>
        <Plus />
        New server
      </Button>
    );
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button {...triggerProps} />}>
        <Plus />
        New server
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-auto min-w-48">
        <DropdownMenuGroup>
          <DropdownMenuLabel>Choose a project</DropdownMenuLabel>
          {allowed.map((row) => (
            <DropdownMenuItem
              key={row.project.id}
              onClick={() => navigate(paths.newServer(org, row.project.id))}
            >
              <ProjectGlyph look={lookOf(looks, row.project.id, row.project.name)} />
              <span className="truncate">{row.project.name}</span>
            </DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function NoMatches({
  query,
  state,
  onClearFilters,
}: {
  readonly query: string;
  readonly state: StateFilter | null;
  readonly onClearFilters: () => void;
}) {
  const trimmed = query.trim();
  const both = trimmed !== "" && state !== null;
  return (
    <EmptyState
      icon="search"
      title={trimmed === "" && state !== null ? state.none : "No matching projects or servers"}
      className="py-8"
      action={
        <Button variant="outline" onClick={onClearFilters}>
          {both ? "Clear filters" : "Clear filter"}
        </Button>
      }
    >
      {trimmed !== "" ? (
        <>
          No projects or servers match “{trimmed}”{state === null ? "." : ` under ${state.label}.`}
        </>
      ) : undefined}
    </EmptyState>
  );
}

function Tiles({
  org,
  shown,
  needle,
  query,
  state,
  layout,
  total,
  pins,
  person,
  canCreateProject,
  onCreateProject,
  onClearFilters,
}: {
  readonly org: string;
  readonly shown: ReadonlyArray<ShownProject>;
  readonly needle: string;
  readonly query: string;
  readonly state: StateFilter | null;
  readonly layout: Layout;
  readonly total: number;
  readonly pins: ReadonlyArray<string>;
  readonly person: string;
  readonly canCreateProject: boolean;
  readonly onCreateProject: () => void;
  readonly onClearFilters: () => void;
}) {
  const looks = useLooks();
  if (shown.length > 0) {
    const Item = layout === "list" ? ProjectRow : ProjectTile;
    const items = shown.map(({ summary, only }) => (
      <Item
        key={summary.project.id}
        org={org}
        summary={summary}
        needle={needle}
        only={only}
        look={lookOf(looks, summary.project.id, summary.project.name)}
        pinned={pins.includes(summary.project.id)}
        onTogglePin={() => togglePin(person, summary.project.id)}
      />
    ));
    return layout === "list" ? (
      <Card className="divide-y">
        <div className="flex items-center gap-3 bg-card px-4 py-2 text-xs font-medium text-muted-foreground">
          <span className="min-w-0 flex-1">Project</span>
          <span className="hidden w-40 shrink-0 @xl:block @3xl:w-56">Servers</span>
          <span className="w-16 shrink-0 text-right">Up</span>
          <div className="hidden w-32 shrink-0 grid-cols-2 gap-2 text-right @2xl:grid">
            <span>CPU</span>
            <span>RAM</span>
          </div>
          <span aria-hidden className="w-7 shrink-0" />
        </div>
        {items}
      </Card>
    ) : (
      <div className="grid gap-3 @xl:grid-cols-2 @min-[58rem]:grid-cols-3 @min-[82rem]:grid-cols-4">
        {items}
      </div>
    );
  }
  if (total > 0) {
    return <NoMatches query={query} state={state} onClearFilters={onClearFilters} />;
  }
  return (
    <EmptyState
      icon="folder"
      title="No projects yet"
      className="py-10"
      action={
        canCreateProject ? (
          <Button variant="outline" onClick={onCreateProject}>
            <Plus />
            New project
          </Button>
        ) : undefined
      }
    />
  );
}

/** How long the page waits for its last reads before showing what it has. */
const PATIENCE_MS = 2_500;

/**
 * Whether to show the servers rather than their placeholder: once every read has answered, so the
 * page settles in one step, or `PATIENCE_MS` after the projects did. It never goes back, so a
 * project added later loads in its own row.
 */
const useRevealed = (listed: boolean, settled: boolean) => {
  const [revealed, setRevealed] = useState(settled);
  if (settled && !revealed) setRevealed(true);
  const waiting = listed && !revealed;
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- one slow project must not hold back the others for long.
  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(() => setRevealed(true), PATIENCE_MS);
    return () => clearTimeout(timer);
  }, [waiting]);
  return revealed;
};

/** `org`'s projects and servers, where this person may add to them, and whether to show them yet. */
const useFleet = (org: string) => {
  const { projects, projectsRead, rows } = useOrgUnits(org);
  const createProject = useCapability({ action: "project.create", targets: { org } });
  const gates = useCapabilities(
    rows.map((row) => ({ action: "unit.create", targets: { project: row.project.id } })),
  );
  const listed = answered(projectsRead);
  const revealed = useRevealed(
    listed,
    listed &&
      rows.every((row) => row.read.state !== "loading") &&
      [createProject, ...gates].every((gate) => gate.state !== "checking"),
  );
  return {
    projects,
    projectsRead,
    rows,
    createProject,
    allowed: rows.filter((_, index) => gates[index]?.allowed === true),
    revealed,
  };
};

/** The list of organisations has usually answered before the organisation itself, and names it too. */
const useOrgName = (org: string) => {
  const organisation = useQuery(orgQuery(org));
  const orgs = useQuery(orgsQuery);
  return (
    organisation.data?.organisation.name ??
    orgs.data?.organisations.find((each) => each.id === org)?.name
  );
};

function ViewControls({
  state,
  onStateChange,
  layout,
  onLayoutChange,
  onClear,
}: {
  readonly state: StateFilter | null;
  readonly onStateChange: (state: StateFilter | null) => void;
  readonly layout: Layout;
  readonly onLayoutChange: (layout: Layout) => void;
  readonly onClear: () => void;
}) {
  return (
    <>
      <StateMenu state={state} onStateChange={onStateChange} />
      {state !== null ? (
        <Button
          variant="ghost"
          size="sm"
          className="h-8 text-muted-foreground hover:text-foreground"
          onClick={onClear}
        >
          <X />
          Clear
        </Button>
      ) : null}
      <div
        role="group"
        aria-label="Project view"
        className="flex items-center gap-0.5 rounded-lg border bg-card p-0.5"
      >
        {LAYOUTS.map(({ id, title, Icon }) => (
          <Tooltip key={id} content={title}>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={title}
              aria-pressed={layout === id}
              className="rounded-md text-muted-foreground aria-pressed:bg-muted aria-pressed:text-foreground"
              onClick={() => onLayoutChange(id)}
            >
              <Icon />
            </Button>
          </Tooltip>
        ))}
      </div>
    </>
  );
}

function FleetBanner({
  orgName,
  status,
  all,
}: {
  readonly orgName: string | undefined;
  readonly status: ReturnType<typeof useFleet>["projectsRead"]["state"];
  readonly all: ReadonlyArray<Summary>;
}) {
  return (
    <Imprime className="rounded-xl ring-1 ring-foreground/10">
      <header className="flex min-h-18 flex-col justify-center gap-1 px-5 py-3.5 sm:min-h-22 sm:px-6 sm:py-4">
        <ScreenHeading className="max-w-3/4 truncate text-2xl leading-tight sm:text-3xl">
          {orgName ?? "Fleet"}
        </ScreenHeading>
        {status !== "failed" ? (
          <div className="flex max-w-4/5 flex-wrap items-center gap-x-4 gap-y-1 text-xs font-medium text-foreground/90 tabular-nums text-shadow-sidebar text-shadow-sm sm:text-sm">
            {status === "loaded" || status === "empty" ? (
              <ServerCounts summaries={all} />
            ) : (
              "Loading servers…"
            )}
          </div>
        ) : null}
      </header>
    </Imprime>
  );
}

function ProjectCount({
  total,
  count,
  filtered,
}: {
  readonly total: number;
  readonly count: number;
  readonly filtered: boolean;
}) {
  return (
    <>
      <h2 className="mr-auto flex items-center gap-2 text-lg font-heading tracking-heading">
        Projects
        {total > 0 ? (
          <span className="text-sm font-normal text-muted-foreground tabular-nums">
            {filtered ? `${count} of ${total}` : total}
          </span>
        ) : null}
      </h2>
      <span className="sr-only" role="status">
        {filtered ? `${count} of ${total} projects` : ""}
      </span>
    </>
  );
}

export function Home({ org }: { readonly org: string }) {
  const mobile = useIsMobile();
  const orgName = useOrgName(org);
  const person = useMe().person.id;
  const pins = usePins(person);
  const { projects, projectsRead, rows, createProject, allowed, revealed } = useFleet(org);
  const [addingProject, setAddingProject] = useState(false);
  const samples = useSampleHistories();
  const all = rows.map((row) => summarise(row.project, row.read, samples));
  const summaries = pinnedFirst(all, pins, (each) => each.project.id);
  const [query, setQuery] = useState("");
  const [state, setState] = useState<StateFilter | null>(null);
  const [layout, setLayout] = useDesktopLayout();
  const toolbar = useRef<HTMLDivElement>(null);
  const needle = query.trim().toLowerCase();
  const shown = filter(summaries, needle);
  const visible = narrow(shown, state);
  const filtered = needle !== "" || state !== null;
  const first = projects.data !== undefined && rows.length === 0;

  const openMatch = () => {
    const match = visible.find(({ summary }) => state === null || summary.read === "loaded");
    if (needle === "" || match === undefined) return;
    const unit = match.summary.units.find((each) => match.only?.has(each.id) === true);
    navigate(
      unit === undefined
        ? paths.project(org, match.summary.project.id)
        : paths.server(org, unit.id),
    );
  };

  const clearFilters = () => {
    setQuery("");
    setState(null);
    toolbar.current?.querySelector<HTMLInputElement>("input")?.focus();
  };

  const content = mobile ? (
    <MobileFleet
      org={org}
      orgName={orgName}
      projects={projects}
      projectsRead={projectsRead}
      revealed={revealed}
      all={all}
      summaries={summaries}
      shown={visible}
      state={state}
      onStateChange={setState}
      query={query}
      needle={needle}
      onQueryChange={setQuery}
      onOpenFirst={openMatch}
      pins={pins}
      person={person}
      canCreateProject={createProject.allowed}
      onCreateProject={() => setAddingProject(true)}
      newServer={<NewServer org={org} allowed={allowed} first={first} compact />}
    />
  ) : (
    <div
      data-panel-page
      className="mx-auto flex w-full max-w-384 min-w-0 flex-1 flex-col gap-5 px-4 pt-4 pb-8 md:gap-6 md:px-6 md:pt-6 md:pb-12"
    >
      <FleetBanner orgName={orgName} status={projectsRead.state} all={all} />
      <section className="@container flex min-w-0 flex-col gap-3" aria-label="Projects">
        <div ref={toolbar} className="flex flex-wrap items-center gap-2">
          <ProjectCount total={summaries.length} count={visible.length} filtered={filtered} />
          <div className="order-last flex w-full flex-wrap items-center gap-2 @min-[54rem]:order-none @min-[54rem]:w-auto">
            <QuickFilter
              label="Filter projects and servers"
              className="min-w-48 flex-1 @min-[54rem]:w-64 @min-[54rem]:flex-none"
              value={query}
              onChange={setQuery}
              onOpenFirst={openMatch}
            />
            {summaries.length > 0 ? (
              <ViewControls
                state={state}
                onStateChange={setState}
                layout={layout}
                onLayoutChange={setLayout}
                onClear={clearFilters}
              />
            ) : null}
          </div>
          {createProject.allowed && projectsRead.state !== "empty" ? (
            <Button
              variant="outline"
              aria-label="New project"
              onClick={() => setAddingProject(true)}
            >
              <FolderPlus />
              <span className="hidden @min-[22rem]:inline">New project</span>
            </Button>
          ) : null}
          <NewServer org={org} allowed={allowed} first={first} />
        </div>
        <Loaded query={projects}>
          {() => (
            <Tiles
              org={org}
              shown={visible}
              needle={needle}
              query={query}
              state={state}
              layout={layout}
              total={summaries.length}
              pins={pins}
              person={person}
              canCreateProject={createProject.allowed}
              onCreateProject={() => setAddingProject(true)}
              onClearFilters={clearFilters}
            />
          )}
        </Loaded>
      </section>
    </div>
  );
  return (
    <>
      {content}
      {addingProject ? (
        <NewProjectDialog org={org} onClose={() => setAddingProject(false)} />
      ) : null}
    </>
  );
}
