import { useQuery } from "@tanstack/react-query";
import { Box, Database, Gamepad2, GitBranch, Globe, Layers, Plus } from "lucide-react";
import { useState, type ReactNode } from "react";

import { buildsQuery, isActive, isDeployable } from "../api/builds.ts";
import { useCapability, type Capability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { answered, dataOf, remoteOf, type RemoteData } from "../api/remote.ts";
import { Link } from "../navigation/Link.tsx";
import { paths } from "../navigation/router.ts";
import { Badge } from "../ui/Badge.tsx";
import { cn } from "../ui/cn.ts";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Input } from "../ui/Field.tsx";
import { Icon } from "../ui/Icons.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { Spinner } from "../ui/shadcn/spinner.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { APP_PRESETS, type AppPreset } from "./AppPresets.ts";
import { BUILD_STATES, repoLabel, shortCommit } from "./buildView.ts";
import { NewBuildDialog } from "./NewBuildDialog.tsx";
import type { Draft } from "./newServerDraft.ts";

type Tone = "game" | AppPreset["tone"] | "image" | "build";

const TILES: Readonly<Record<Tone, { readonly icon: ReactNode; readonly className: string }>> = {
  game: { icon: <Gamepad2 />, className: "bg-tone-game/12 text-tone-game" },
  database: { icon: <Database />, className: "bg-tone-database/12 text-tone-database" },
  web: { icon: <Globe />, className: "bg-tone-web/12 text-tone-web" },
  service: { icon: <Layers />, className: "bg-tone-service/12 text-tone-service" },
  image: { icon: <Box />, className: "bg-muted text-muted-foreground" },
  build: { icon: <GitBranch />, className: "bg-muted text-muted-foreground" },
};

function Choice({
  tone,
  title,
  detail,
  picked,
  disabled = false,
  badge,
  onPick,
}: {
  readonly tone: Tone;
  readonly title: string;
  readonly detail: ReactNode;
  readonly picked: boolean;
  readonly disabled?: boolean;
  readonly badge?: ReactNode;
  readonly onPick: () => void;
}) {
  const tile = TILES[tone];
  return (
    <button
      type="button"
      role="radio"
      aria-checked={picked}
      disabled={disabled}
      onClick={onPick}
      className={cn(
        "flex min-w-0 items-center gap-3 rounded-lg border p-3 text-left transition-colors outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/35",
        picked ? "border-primary bg-muted/50 ring-2 ring-primary/30" : "hover:bg-muted/50",
        disabled && "cursor-not-allowed opacity-60 hover:bg-transparent",
      )}
    >
      <span
        className={cn(
          "flex size-8 shrink-0 items-center justify-center rounded-md [&_svg]:size-4",
          tile.className,
        )}
      >
        {tile.icon}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2">
          <span className="truncate text-sm font-medium">{title}</span>
          {badge}
        </span>
        <span className="block truncate font-mono text-xs text-muted-foreground">{detail}</span>
      </span>
    </button>
  );
}

function Group({
  title,
  hint,
  children,
}: {
  readonly title: string;
  readonly hint?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-2.5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-sm font-medium">{title}</h3>
        {hint === undefined ? null : <span className="text-xs text-muted-foreground">{hint}</span>}
      </div>
      <div
        role="radiogroup"
        aria-label={title}
        className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3"
      >
        {children}
      </div>
    </section>
  );
}

const matches = (query: string, ...texts: ReadonlyArray<string>) => {
  const needle = query.trim().toLowerCase();
  return needle === "" || texts.some((text) => text.toLowerCase().includes(needle));
};

function Builds({
  org,
  project,
  query,
  draft,
  onBuild,
}: {
  readonly org: string;
  readonly project: string;
  readonly query: string;
  readonly draft: Draft;
  readonly onBuild: (build: Schemas["Build"]) => void;
}) {
  const list = useCapability({ action: "build.list", targets: { project } });
  const create = useCapability({ action: "build.create", targets: { project } });
  const read = remoteOf(
    useQuery({ ...buildsQuery(project), enabled: list.allowed }),
    (data) => data.builds,
  );
  const builds = answered(read) ? read.data : [];
  const [creating, setCreating] = useState(false);
  if (!list.allowed && !create.allowed) return null;
  const shown = builds.filter(
    (build) =>
      (isDeployable(build) || isActive(build.state)) && matches(query, build.repository, build.ref),
  );
  return (
    <Group title="Git builds" hint="Images built from Git repositories in this project">
      {read.state === "failed" ? (
        <ProblemBanner title="Could not load builds" error={read.error} onRetry={read.retry} />
      ) : null}
      {shown.map((build) => (
        <Choice
          key={build.id}
          tone="build"
          title={repoLabel(build.repository)}
          detail={`${build.ref}${build.commit === null ? "" : ` @ ${shortCommit(build.commit)}`}`}
          picked={draft.source === "build" && draft.build === build.id}
          disabled={!isDeployable(build)}
          badge={
            isActive(build.state) ? (
              <Badge tone={BUILD_STATES[build.state].tone} size="sm">
                {BUILD_STATES[build.state].label}
              </Badge>
            ) : null
          }
          onPick={() => onBuild(build)}
        />
      ))}
      <Tooltip content={create.allowed ? null : create.reason}>
        <button
          type="button"
          disabled={!create.allowed}
          onClick={() => setCreating(true)}
          className="flex min-w-0 items-center gap-3 rounded-lg border border-dashed p-3 text-left text-sm text-muted-foreground transition-colors outline-none hover:bg-muted/50 hover:text-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/35 disabled:cursor-not-allowed disabled:opacity-60"
        >
          <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted [&_svg]:size-4">
            <Plus />
          </span>
          Build from a Git repository
        </button>
      </Tooltip>
      {creating ? (
        <NewBuildDialog org={org} project={project} onClose={() => setCreating(false)} />
      ) : null}
    </Group>
  );
}

function NoRecipes({ org, admin }: { readonly org: string; readonly admin: boolean }) {
  return (
    <EmptyState
      icon="file"
      title="No recipes to run here yet"
      action={
        admin ? (
          <Link to={paths.org(org, "budget")} className="text-sm underline">
            Choose this organisation's recipes
          </Link>
        ) : undefined
      }
    >
      Servers in this organisation run from recipes, and none is available to it yet. The node admin
      adds recipes and chooses which ones each organisation can run.
    </EmptyState>
  );
}

function Recipes({
  recipes,
  query,
  hint,
  draft,
  onRecipe,
}: {
  readonly recipes: RemoteData<ReadonlyArray<Schemas["Recipe"]>>;
  readonly query: string;
  readonly hint: string;
  readonly draft: Draft;
  readonly onRecipe: (recipe: Schemas["Recipe"]) => void;
}) {
  const all = dataOf(recipes) ?? [];
  const games = all.filter((recipe) => matches(query, recipe.name, recipe.slug));
  return (
    <Group title="Game servers" hint={hint}>
      {games.map((recipe) => (
        <Choice
          key={recipe.id}
          tone="game"
          title={recipe.name}
          detail={`revision ${recipe.latestRevision.number}`}
          picked={draft.source === "recipe" && draft.recipe === recipe.latestRevision.id}
          onPick={() => onRecipe(recipe)}
        />
      ))}
      {recipes.state === "loading" ? (
        <Spinner className="text-muted-foreground" />
      ) : recipes.state === "failed" ? (
        <ProblemBanner
          className="sm:col-span-2 xl:col-span-3"
          title="Could not load recipes"
          error={recipes.error}
          onRetry={recipes.retry}
        />
      ) : games.length === 0 ? (
        <p className="text-sm text-muted-foreground sm:col-span-2 xl:col-span-3">
          {all.length === 0
            ? "No recipes available to this organisation yet."
            : "No matching recipes."}
        </p>
      ) : null}
    </Group>
  );
}

export function SourceStep({
  org,
  project,
  recipes,
  custom,
  recipesOnly,
  admin,
  draft,
  onRecipe,
  onPreset,
  onImage,
  onBuild,
}: {
  readonly org: string;
  readonly project: string;
  readonly recipes: RemoteData<ReadonlyArray<Schemas["Recipe"]>>;
  /** Whether this person may run an image or a build in this project (`unit.custom`). */
  readonly custom: Capability;
  /** The organisation's policy only runs recipes. */
  readonly recipesOnly: boolean;
  readonly admin: boolean;
  readonly draft: Draft;
  readonly onRecipe: (recipe: Schemas["Recipe"]) => void;
  readonly onPreset: (preset: AppPreset) => void;
  readonly onImage: () => void;
  readonly onBuild: (build: Schemas["Build"]) => void;
}) {
  const [query, setQuery] = useState("");
  if (recipes.state === "empty" && custom.state === "denied")
    return <NoRecipes org={org} admin={admin} />;
  const presets = APP_PRESETS.filter((preset) =>
    matches(query, preset.title, preset.description, preset.image),
  );
  const searched = custom.allowed ? "Search recipes, presets, and builds" : "Search recipes";
  return (
    <div className="flex flex-col gap-6">
      {custom.state === "failed" ? (
        <ProblemBanner
          title="Could not check which sources you can use"
          error={custom.error}
          onRetry={custom.retry}
        />
      ) : null}
      <div className="relative">
        <Icon
          name="search"
          className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted-foreground"
        />
        <Input
          type="search"
          aria-label={searched}
          placeholder={searched}
          className="pl-8"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>
      <Recipes
        recipes={recipes}
        query={query}
        hint={
          recipesOnly
            ? "This organisation only runs recipes"
            : "Recipes with install steps, console support, and storage"
        }
        draft={draft}
        onRecipe={onRecipe}
      />
      {custom.allowed ? (
        <>
          <Group title="Apps and services" hint="Presets prefill sensible defaults you can adjust">
            {presets.map((preset) => (
              <Choice
                key={preset.id}
                tone={preset.tone}
                title={preset.title}
                detail={preset.image}
                picked={draft.source === "preset" && draft.preset === preset.id}
                onPick={() => onPreset(preset)}
              />
            ))}
            <Choice
              tone="image"
              title="Custom image"
              detail="Any container registry"
              picked={draft.source === "image"}
              onPick={onImage}
            />
          </Group>
          <Builds org={org} project={project} query={query} draft={draft} onBuild={onBuild} />
        </>
      ) : null}
    </div>
  );
}
