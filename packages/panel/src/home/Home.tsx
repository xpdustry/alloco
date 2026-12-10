import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Folder, Plus, Search } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useCapabilities, useCapability } from "../api/capabilities.ts";
import { orgQuery } from "../api/catalog.ts";
import { useLatestSamples } from "../api/events.ts";
import { historyQuery } from "../api/operations.ts";
import { Feed } from "../history/Feed.tsx";
import { CardLinkHeader } from "../navigation/CardLinkHeader.tsx";
import { useMe } from "../navigation/me.ts";
import { navigate, paths } from "../navigation/router.ts";
import { pinnedFirst, togglePin, usePins } from "../pins/pins.ts";
import { lookOf, useLooks } from "../projects/look.ts";
import { unitNamesOf, useOrgUnits, type ProjectUnits } from "../projects/orgUnits.ts";
import { NewProjectDialog } from "../projects/ProjectDialogs.tsx";
import { ProjectGlyph } from "../projects/ProjectIcon.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { Page } from "../ui/Page.tsx";
import { Button } from "../ui/shadcn/button.tsx";
import { Card, CardContent } from "../ui/shadcn/card.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "../ui/shadcn/dropdown-menu.tsx";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/shadcn/empty.tsx";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/shadcn/input-group.tsx";
import { Kbd } from "../ui/shadcn/kbd.tsx";
import { ProjectTile, summarise, type Summary } from "./ProjectTile.tsx";

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

const subtitleOf = (summaries: ReadonlyArray<Summary>) => {
  const units = summaries.reduce((total, each) => total + each.units.length, 0);
  const running = summaries.reduce((total, each) => total + each.running, 0);
  const unread = summaries.filter((each) => each.read === "failed").length;
  if (unread === 0) {
    return [
      `${running} of ${plural(units, "server")} running`,
      plural(summaries.length, "project"),
    ];
  }
  return [
    `${plural(unread, "project")} failed to load`,
    ...(units === 0 ? [] : [`${running} of ${plural(units, "server")} running`]),
    plural(summaries.length, "project"),
  ];
};

interface Shown {
  readonly summary: Summary;
  readonly only: ReadonlySet<string> | undefined;
}

const filter = (summaries: ReadonlyArray<Summary>, needle: string): ReadonlyArray<Shown> => {
  if (needle === "") return summaries.map((summary) => ({ summary, only: undefined }));
  return summaries.flatMap((summary): ReadonlyArray<Shown> => {
    if (summary.project.name.toLowerCase().includes(needle)) return [{ summary, only: undefined }];
    const hits = summary.units.filter((unit) => unit.name.toLowerCase().includes(needle));
    return hits.length > 0 ? [{ summary, only: new Set(hits.map((unit) => unit.id)) }] : [];
  });
};

const isTyping = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));

/** With no project yet, New server starts by naming one, so a first server is one click away. */
function FirstServer({ org }: { readonly org: string }) {
  const gate = useCapability({ action: "project.create", targets: { org } });
  const [naming, setNaming] = useState(false);
  if (!gate.allowed) return null;
  return (
    <>
      <Button onClick={() => setNaming(true)}>
        <Plus />
        New server
      </Button>
      {naming ? <NewProjectDialog org={org} forServer onClose={() => setNaming(false)} /> : null}
    </>
  );
}

function NewServer({
  org,
  rows,
  loaded,
}: {
  readonly org: string;
  readonly rows: ReadonlyArray<ProjectUnits>;
  readonly loaded: boolean;
}) {
  const looks = useLooks();
  const gates = useCapabilities(
    rows.map((row) => ({ action: "unit.create", targets: { project: row.project.id } })),
  );
  const allowed = rows.filter((_, index) => gates[index]?.allowed === true);
  const [only] = allowed;
  if (loaded && rows.length === 0) return <FirstServer org={org} />;
  if (only === undefined) return null;
  if (allowed.length === 1) {
    return (
      <Button onClick={() => navigate(paths.newServer(org, only.project.id))}>
        <Plus />
        New server
      </Button>
    );
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button />}>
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

function Activity({
  org,
  rows,
}: {
  readonly org: string;
  readonly rows: ReadonlyArray<ProjectUnits>;
}) {
  const history = useInfiniteQuery(historyQuery(`org:${org}`));
  return (
    <Card className="gap-0 py-0">
      <CardLinkHeader to={paths.history(org)}>Activity</CardLinkHeader>
      <CardContent className="px-3 py-4">
        <Loaded query={history}>
          {(data) => (
            <Feed
              entries={data.pages.flatMap((page) => page.entries).slice(0, 4)}
              units={unitNamesOf(org, rows)}
            />
          )}
        </Loaded>
      </CardContent>
    </Card>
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
  readonly shown: ReadonlyArray<Shown>;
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
      <div className="grid grid-tiles gap-3">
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
      <p className="py-6 text-center text-sm text-muted-foreground">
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

export function Home({ org }: { readonly org: string }) {
  const organisation = useQuery(orgQuery(org));
  const person = useMe().person.id;
  const pins = usePins(person);
  const { projects, rows } = useOrgUnits(org);
  const createProject = useCapability({ action: "project.create", targets: { org } });
  const [addingProject, setAddingProject] = useState(false);
  const samples = useLatestSamples();
  const all = rows.map((row) => summarise(row.project, row.read, samples));
  const summaries = pinnedFirst(all, pins, (each) => each.project.id);
  const [query, setQuery] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const needle = query.trim().toLowerCase();
  const shown = filter(summaries, needle);

  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- `/` focuses the filter from anywhere on the page, a window-level key binding.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "/" || isTyping(event.target)) return;
      event.preventDefault();
      input.current?.focus();
    };
    globalThis.addEventListener("keydown", onKey);
    return () => globalThis.removeEventListener("keydown", onKey);
  }, []);

  const openFirst = () => {
    const [first] = shown;
    if (first === undefined) return;
    const unit = first.summary.units.find((each) => first.only?.has(each.id) === true);
    navigate(
      unit === undefined
        ? paths.project(org, first.summary.project.id)
        : paths.server(org, unit.id),
    );
  };

  return (
    <Page
      title={organisation.data?.organisation.name ?? "Home"}
      description={subtitleOf(all).map((part) => (
        <span key={part}>{part}</span>
      ))}
      actions={
        <>
          {createProject.allowed ? (
            <Button variant="outline" onClick={() => setAddingProject(true)}>
              <Plus />
              New project
            </Button>
          ) : null}
          <NewServer org={org} rows={rows} loaded={projects.data !== undefined} />
        </>
      }
    >
      <div className="grid items-start gap-6 lg:grid-rail">
        <div className="flex min-w-0 flex-col gap-4">
          <InputGroup className="h-10">
            <InputGroupAddon>
              <Search />
            </InputGroupAddon>
            <InputGroupInput
              ref={input}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") openFirst();
                if (event.key === "Escape") setQuery("");
              }}
              placeholder="Filter projects and servers"
              aria-label="Filter projects and servers"
              enterKeyHint="go"
            />
            <InputGroupAddon align="inline-end" className="hidden md:flex">
              <Kbd>/</Kbd>
            </InputGroupAddon>
          </InputGroup>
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
        </div>
        <aside className="flex min-w-0 flex-col gap-6" aria-label="Activity">
          <Activity org={org} rows={rows} />
        </aside>
      </div>
      {addingProject ? (
        <NewProjectDialog org={org} onClose={() => setAddingProject(false)} />
      ) : null}
    </Page>
  );
}
