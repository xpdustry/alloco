import { useQuery } from "@tanstack/react-query";
import { Folder, FolderPlus, Plus } from "lucide-react";
import { useEffect, useState } from "react";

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
import { Loaded } from "../ui/Loaded.tsx";
import { Page } from "../ui/Page.tsx";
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
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/shadcn/empty.tsx";
import { useIsMobile } from "../ui/shadcn/sidebar.tsx";
import { StatusDot } from "../ui/StatusDot.tsx";
import { unitView } from "../units/UnitState.tsx";
import { MobileFleet, type ShownProject } from "./MobileFleet.tsx";
import { ProjectTile, summarise, type Summary } from "./ProjectTile.tsx";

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
        .toSorted(([a], [b]) => Number(b === "running") - Number(a === "running"))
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
function FirstServer({ org }: { readonly org: string }) {
  const gate = useCapability({ action: "project.create", targets: { org } });
  const [naming, setNaming] = useState(false);
  if (!gate.allowed) return null;
  return (
    <>
      <Button variant="brand" onClick={() => setNaming(true)}>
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
  if (first) return <FirstServer org={org} />;
  if (only === undefined) return null;
  const triggerProps = compact
    ? ({
        variant: "ghost",
        size: "sm",
        className: "h-9 text-muted-foreground hover:text-foreground",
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
              <ProjectGlyph look={lookOf(looks, row.project.id)} />
              <span className="truncate">{row.project.name}</span>
            </DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function Tiles({
  org,
  shown,
  needle,
  query,
  total,
  pins,
  person,
  canCreateProject,
  onCreateProject,
}: {
  readonly org: string;
  readonly shown: ReadonlyArray<ShownProject>;
  readonly needle: string;
  readonly query: string;
  readonly total: number;
  readonly pins: ReadonlyArray<string>;
  readonly person: string;
  readonly canCreateProject: boolean;
  readonly onCreateProject: () => void;
}) {
  const looks = useLooks();
  if (shown.length > 0) {
    return (
      <div className="grid gap-3 @xl:grid-cols-2 @min-[58rem]:grid-cols-3 @min-[82rem]:grid-cols-4">
        {shown.map(({ summary, only }) => (
          <ProjectTile
            key={summary.project.id}
            org={org}
            summary={summary}
            needle={needle}
            only={only}
            look={lookOf(looks, summary.project.id)}
            pinned={pins.includes(summary.project.id)}
            onTogglePin={() => togglePin(person, summary.project.id)}
          />
        ))}
      </div>
    );
  }
  if (total > 0) {
    return (
      <p className="py-6 text-center text-sm wrap-anywhere text-muted-foreground">
        No projects or servers match “{query.trim()}”.
      </p>
    );
  }
  return (
    <Empty className="py-10">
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
  );
}

/** How long the page waits for its last reads before showing what it has. */
const PATIENCE_MS = 2_500;

/**
 * Whether to show `org`'s servers rather than their placeholder: once every read has answered, so
 * the page settles in one step, or `PATIENCE_MS` after the projects did. It never goes back, so a
 * project added later loads in its own row.
 */
const useRevealed = (org: string, listed: boolean, settled: boolean) => {
  const [revealed, setRevealed] = useState(settled ? org : null);
  if (settled && revealed !== org) setRevealed(org);
  const waiting = listed && revealed !== org;
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- one slow project must not hold back the others for long.
  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(() => setRevealed(org), PATIENCE_MS);
    return () => clearTimeout(timer);
  }, [org, waiting]);
  return revealed === org;
};

/** `org`'s projects and servers, where this person may add to them, and whether to show them yet. */
const useFleet = (org: string) => {
  const { projects, projectsRead, rows } = useOrgUnits(org);
  const createProject = useCapability({ action: "project.create", targets: { org } });
  const gates = useCapabilities(
    rows.map((row) => ({ action: "unit.create", targets: { project: row.project.id } })),
  );
  const listed = projectsRead.state !== "loading";
  const revealed = useRevealed(
    org,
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
  const needle = query.trim().toLowerCase();
  const shown = filter(summaries, needle);
  const first = projects.data !== undefined && rows.length === 0;

  const openFirst = () => {
    const [first] = shown;
    if (needle === "" || first === undefined) return;
    const unit = first.summary.units.find((each) => first.only?.has(each.id) === true);
    navigate(
      unit === undefined
        ? paths.project(org, first.summary.project.id)
        : paths.server(org, unit.id),
    );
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
      shown={shown}
      query={query}
      needle={needle}
      onQueryChange={setQuery}
      onOpenFirst={openFirst}
      pins={pins}
      person={person}
      canCreateProject={createProject.allowed}
      onCreateProject={() => setAddingProject(true)}
      newServer={<NewServer org={org} allowed={allowed} first={first} compact />}
    />
  ) : (
    <Page
      headerClassName="lake-header min-h-18 justify-center sm:min-h-22 rounded-xl px-4 py-2 ring-1 ring-foreground/10 sm:justify-start sm:px-5"
      title={
        <span className="text-2xl font-bold tracking-tight sm:text-3xl">{orgName ?? "Home"}</span>
      }
      description={
        projectsRead.state !== "failed" ? (
          <span className="flex flex-wrap gap-x-4 gap-y-1 text-xs font-medium text-foreground text-shadow-background text-shadow-sm sm:text-sm">
            {answered(projectsRead) ? <ServerCounts summaries={all} /> : "Loading servers…"}
          </span>
        ) : undefined
      }
    >
      <section className="@container flex min-w-0 flex-col gap-3" aria-label="Projects">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="mr-auto flex items-center gap-2 text-lg font-heading tracking-heading">
            Projects
            {summaries.length > 0 ? (
              <span className="text-sm font-normal text-muted-foreground tabular-nums">
                {shown.length}
              </span>
            ) : null}
          </h2>
          <QuickFilter
            label="Filter projects and servers"
            className="order-last @2xl:order-none @2xl:w-64"
            value={query}
            onChange={setQuery}
            onOpenFirst={openFirst}
          />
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
              shown={shown}
              needle={needle}
              query={query}
              total={summaries.length}
              pins={pins}
              person={person}
              canCreateProject={createProject.allowed}
              onCreateProject={() => setAddingProject(true)}
            />
          )}
        </Loaded>
      </section>
    </Page>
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
