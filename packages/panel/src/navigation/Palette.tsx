import { useQueries, useQuery } from "@tanstack/react-query";
import {
  Activity,
  Bot,
  Box,
  Building2,
  Gamepad2,
  History,
  House,
  Logs,
  ScrollText,
  Settings,
  Share2,
} from "lucide-react";
import { useEffect } from "react";

import { orgsQuery, projectsQuery, recipesQuery, unitsQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { answered, type Failure, failureOf, type RemoteData, remoteOf } from "../api/remote.ts";
import { ORG_TAB_LABELS, useOrgTabGates, visibleTabs } from "../org/tabs.ts";
import { lookOf, useLooks } from "../projects/look.ts";
import { ProjectGlyph } from "../projects/ProjectIcon.tsx";
import { cn } from "../ui/cn.ts";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import {
  Command,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from "../ui/shadcn/command.tsx";
import { useHoldsOnNode } from "./me.ts";
import { setPalette, togglePalette, usePaletteOpen } from "./palette.ts";
import { navigate, paths } from "./router.ts";

const KIND_LOOKS: Readonly<Record<Schemas["UnitKind"], string>> = {
  game: "bg-tone-game/12 text-tone-game ring-tone-game/25",
  app: "bg-tone-service/12 text-tone-service ring-tone-service/25",
};

function KindTile({ kind }: { readonly kind: Schemas["UnitKind"] }) {
  const Glyph = kind === "game" ? Gamepad2 : Box;
  return (
    <span
      aria-hidden
      className={cn(
        "inline-flex size-5 shrink-0 items-center justify-center rounded ring-1 ring-inset [&_svg]:size-3",
        KIND_LOOKS[kind],
      )}
    >
      <Glyph />
    </span>
  );
}

const go = (to: string) => () => {
  setPalette(false);
  navigate(to);
};

const useShortcut = () => {
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- listens for the global ⌘K / Ctrl+K shortcut while the shell is mounted.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() === "k" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        if (!event.repeat) togglePalette();
      }
    };
    globalThis.addEventListener("keydown", onKey);
    return () => globalThis.removeEventListener("keydown", onKey);
  }, []);
};

interface Found {
  readonly org: Schemas["Organisation"];
  readonly projects: ReadonlyArray<Schemas["Project"]>;
  readonly units: ReadonlyArray<{ readonly unit: Schemas["Unit"]; readonly project: string }>;
}

const useFindables = (
  open: boolean,
): {
  readonly found: ReadonlyArray<Found>;
  readonly failure: Failure | null;
  readonly loading: boolean;
} => {
  const orgsRead = remoteOf(useQuery(orgsQuery), (data) => data.organisations);
  const orgs = answered(orgsRead) ? orgsRead.data : [];
  const projectReads = useQueries({
    queries: orgs.map((org) => ({ ...projectsQuery(org.id), enabled: open })),
    combine: (results) => results.map((result) => remoteOf(result, (data) => data.projects)),
  });
  const projects = projectReads.map((read) => (answered(read) ? read.data : []));
  const all = projects.flat();
  const unitReads = useQueries({
    queries: all.map((project) => ({ ...unitsQuery(project.id), enabled: open })),
    combine: (results) => results.map((result) => remoteOf(result, (data) => data.units)),
  });
  const units = unitReads.map((read) => (answered(read) ? read.data : []));
  const names = new Map(all.map((project) => [project.id, project.name]));
  const unitsOf = (org: string) =>
    all.flatMap((project, index) =>
      project.organisationId === org
        ? (units[index] ?? []).map((unit) => ({ unit, project: names.get(project.id) ?? "" }))
        : [],
    );
  const reads = [orgsRead, ...projectReads, ...unitReads];
  return {
    loading: reads.some((read) => read.state === "loading"),
    found: orgs.map((org, index) => ({
      org,
      projects: projects[index] ?? [],
      units: unitsOf(org.id),
    })),
    failure: failureOf(reads),
  };
};

function OrgPages({ org }: { readonly org: string }) {
  const tabs = visibleTabs(useOrgTabGates(org));
  return tabs.map((tab) => (
    <CommandItem
      key={tab}
      value={`page organisation ${ORG_TAB_LABELS[tab]}`}
      onSelect={go(paths.org(org, tab))}
    >
      <Settings />
      {ORG_TAB_LABELS[tab]}
    </CommandItem>
  ));
}

function RecipeItems({ read }: { readonly read: RemoteData<ReadonlyArray<Schemas["Recipe"]>> }) {
  if (read.state === "loading" || read.state === "empty") return null;
  return (
    <>
      <CommandSeparator />
      <CommandGroup heading="Recipes">
        {read.state === "failed" ? (
          <ProblemBanner
            className="m-1"
            title="Could not load recipes"
            error={read.error}
            onRetry={read.retry}
          />
        ) : null}
        {(answered(read) ? read.data : []).map((recipe) => (
          <CommandItem
            key={recipe.id}
            value={`recipe ${recipe.name} ${recipe.slug} ${recipe.id}`}
            onSelect={go(paths.recipe(recipe.id))}
          >
            <ScrollText />
            <span className="min-w-0 flex-1 wrap-anywhere">
              {recipe.name}
              <span className="block font-mono text-xs text-muted-foreground">{recipe.slug}</span>
            </span>
          </CommandItem>
        ))}
      </CommandGroup>
    </>
  );
}

function Unloaded({ failure }: { readonly failure: Failure | null }) {
  return failure === null ? null : (
    <ProblemBanner
      className="m-2"
      title="Some servers and projects could not be loaded"
      hint="Results show only what loaded."
      error={failure.error}
      onRetry={failure.retry}
    />
  );
}

export function Palette({ org }: { readonly org: string | null }) {
  const node = useHoldsOnNode("node", "read");
  const access = useHoldsOnNode("access", "read");
  const looks = useLooks();
  const open = usePaletteOpen();
  useShortcut();
  const { found, failure, loading } = useFindables(open);
  const recipes = remoteOf(useQuery({ ...recipesQuery, enabled: open }), (data) => data.recipes);
  const many = found.length > 1;
  return (
    <CommandDialog
      open={open}
      onOpenChange={setPalette}
      title="Search"
      description="Search servers, projects, recipes, and pages"
    >
      <Command className="**:data-[selected=true]:bg-muted **:data-selected:bg-transparent">
        <CommandInput placeholder="Search all organisations…" />
        <Unloaded failure={failure} />
        <CommandList>
          <CommandEmpty>
            {loading || recipes.state === "loading" ? "Searching…" : "No matching results."}
          </CommandEmpty>
          <CommandGroup heading="Servers">
            {found.flatMap(({ org: each, units }) =>
              units.map(({ unit, project }) => (
                <CommandItem
                  key={unit.id}
                  value={`server ${unit.name} ${project} ${each.name} ${unit.id}`}
                  onSelect={go(paths.server(each.id, unit.id))}
                >
                  <KindTile kind={unit.kind} />
                  <span className="min-w-0 flex-1 wrap-anywhere">
                    {unit.name}
                    <span className="flex gap-x-2 text-xs text-muted-foreground">
                      {many ? <span>{each.name}</span> : null}
                      <span>{project}</span>
                    </span>
                  </span>
                </CommandItem>
              )),
            )}
          </CommandGroup>
          <CommandSeparator />
          <CommandGroup heading="Projects">
            {found.flatMap(({ org: each, projects }) =>
              projects.map((project) => (
                <CommandItem
                  key={project.id}
                  value={`project ${project.name} ${each.name} ${project.id}`}
                  onSelect={go(paths.project(each.id, project.id))}
                >
                  <ProjectGlyph look={lookOf(looks, project.id)} />
                  <span className="min-w-0 flex-1 wrap-anywhere">
                    {project.name}
                    {many ? (
                      <span className="block text-xs text-muted-foreground">{each.name}</span>
                    ) : null}
                  </span>
                </CommandItem>
              )),
            )}
          </CommandGroup>
          <CommandSeparator />
          <CommandGroup heading="Pages">
            {org === null ? null : (
              <>
                <CommandItem value="page home fleet" onSelect={go(paths.home(org))}>
                  <House />
                  Home
                </CommandItem>
                <CommandItem
                  value="page organisation activity history"
                  onSelect={go(paths.history(org))}
                >
                  <History />
                  Activity
                </CommandItem>
              </>
            )}
            <CommandItem value="page agents tokens account" onSelect={go(paths.account)}>
              <Bot />
              Account & tokens
            </CommandItem>
            <CommandItem value="page all organisations orgs" onSelect={go(paths.orgs)}>
              <Building2 />
              All organisations
            </CommandItem>
            {org === null ? null : (
              <CommandItem
                value="page shared shares other organisations"
                onSelect={go(paths.shared(org))}
              >
                <Share2 />
                Shared
              </CommandItem>
            )}
            {org === null ? null : <OrgPages org={org} />}
            <CommandItem value="page recipes" onSelect={go(paths.recipes)}>
              <ScrollText />
              Recipes
            </CommandItem>
            {node ? (
              <>
                <CommandItem value="page node admin health" onSelect={go(paths.node())}>
                  <Activity />
                  Node
                </CommandItem>
                <CommandItem value="page node logs" onSelect={go(paths.node("logs"))}>
                  <Logs />
                  Node logs
                </CommandItem>
                <CommandItem
                  value="page node activity history audit"
                  onSelect={go(paths.node("history"))}
                >
                  <History />
                  Node activity
                </CommandItem>
              </>
            ) : null}
            {access && !node ? (
              <CommandItem
                value="page node people roles access"
                onSelect={go(paths.node("people"))}
              >
                <Activity />
                Node
              </CommandItem>
            ) : null}
          </CommandGroup>
          <RecipeItems read={recipes} />
          {many ? (
            <>
              <CommandSeparator />
              <CommandGroup heading="Organisations">
                {found.map(({ org: each }) => (
                  <CommandItem
                    key={each.id}
                    value={`organisation ${each.name}`}
                    onSelect={go(paths.home(each.id))}
                  >
                    <Building2 />
                    {each.name}
                  </CommandItem>
                ))}
              </CommandGroup>
            </>
          ) : null}
        </CommandList>
      </Command>
    </CommandDialog>
  );
}
