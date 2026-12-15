import { Box, Database, GitBranch, Globe, Layers, Plus } from "lucide-react";
import { useState, type ReactNode } from "react";

import { isActive, isDeployable } from "../api/builds.ts";
import { useCapability, type Capability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { dataOf, type RemoteData } from "../api/remote.ts";
import { Link } from "../navigation/Link.tsx";
import { paths } from "../navigation/router.ts";
import { matchesRecipe, profileOf } from "../recipes/catalogue.ts";
import { RecipeIcon } from "../recipes/RecipeIcon.tsx";
import { RecipeResources } from "../recipes/RecipeResources.tsx";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { cn } from "../ui/cn.ts";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Icon } from "../ui/Icons.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { QuickFilter } from "../ui/QuickFilter.tsx";
import { Spinner } from "../ui/shadcn/spinner.tsx";
import { formatRelative, useNow } from "../ui/Time.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { APP_PRESETS, type AppPreset } from "./AppPresets.ts";
import { BUILD_STATES, sourceName, shortCommit } from "./buildView.ts";
import { NewBuildDialog } from "./NewBuildDialog.tsx";
import type { Draft } from "./newServerDraft.ts";

type Tone = AppPreset["tone"] | "build";

const TILES: Readonly<Record<Tone, { readonly icon: ReactNode; readonly className: string }>> = {
  database: { icon: <Database />, className: "bg-tone-database/12 text-tone-database" },
  web: { icon: <Globe />, className: "bg-tone-web/12 text-tone-web" },
  service: { icon: <Layers />, className: "bg-tone-service/12 text-tone-service" },
  build: { icon: <GitBranch />, className: "bg-muted text-muted-foreground" },
};

function Choice({
  tone,
  recipe,
  title,
  detail,
  picked,
  disabled = false,
  badge,
  onPick,
}: {
  readonly title: string;
  readonly detail: ReactNode;
  readonly picked: boolean;
  readonly disabled?: boolean;
  readonly badge?: ReactNode;
  readonly onPick: () => void;
} & (
  | { readonly tone: Tone; readonly recipe?: never }
  | { readonly recipe: Schemas["Recipe"]; readonly tone?: never }
)) {
  const compact = tone !== undefined && tone !== "build";
  return (
    <Tooltip
      className="min-w-0"
      content={
        <span className="flex flex-col wrap-anywhere">
          <span>{title}</span>
          {detail}
        </span>
      }
    >
      <label
        className={cn(
          "relative flex w-full min-w-0 items-center gap-2.5 rounded-lg px-2 py-2 text-left transition-colors has-focus-visible:ring-2 has-focus-visible:ring-ring pointer-coarse:min-h-11",
          picked ? "bg-brand/10" : "hover:bg-muted/60",
          disabled && "cursor-not-allowed opacity-60 hover:bg-transparent",
        )}
      >
        <input
          type="radio"
          name="new-server-source"
          checked={picked}
          disabled={disabled}
          onChange={onPick}
          className="absolute inset-0 size-full cursor-pointer opacity-0 disabled:cursor-not-allowed"
        />
        {recipe ? (
          <RecipeIcon recipe={recipe} />
        ) : (
          <span
            className={cn(
              "flex size-7 shrink-0 items-center justify-center rounded-md [&_svg]:size-4",
              TILES[tone].className,
            )}
          >
            {picked && compact ? <Icon name="check" className="text-brand" /> : TILES[tone].icon}
          </span>
        )}
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-2">
            <span className="truncate text-sm font-medium">{title}</span>
            {badge}
          </span>
          <span
            className={cn(
              "block truncate font-mono text-xs text-muted-foreground",
              compact && "@[17rem]/form:@max-sm/form:sr-only",
            )}
          >
            {detail}
          </span>
        </span>
        {picked && !compact ? <Icon name="check" className="size-4 shrink-0 text-brand" /> : null}
      </label>
    </Tooltip>
  );
}

function Group({
  title,
  hint,
  compact,
  children,
}: {
  readonly title: string;
  readonly hint?: ReactNode;
  readonly compact?: boolean;
  readonly children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-2">
      <div className="flex items-center gap-3">
        <h3 className="text-sm font-medium">{title}</h3>
        <span aria-hidden className="h-px flex-1 bg-border" />
        {hint === undefined ? null : <span className="text-xs text-muted-foreground">{hint}</span>}
      </div>
      <div
        role="group"
        aria-label={title}
        className={cn(
          "-mx-2 grid gap-x-3 gap-y-0.5 @sm/form:grid-cols-2 @3xl/form:grid-cols-3",
          compact && "@[17rem]/form:@max-sm/form:grid-cols-2",
        )}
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

function BuildButton({ org, project }: { readonly org: string; readonly project: string }) {
  const create = useCapability({ action: "build.create", targets: { project } });
  const [creating, setCreating] = useState(false);
  if (!create.allowed) return null;
  return (
    <>
      <Button
        className="touch-target max-md:h-10 @max-xl/form:grow"
        onClick={() => setCreating(true)}
      >
        <Plus /> New build
      </Button>
      {creating ? (
        <NewBuildDialog org={org} project={project} onClose={() => setCreating(false)} />
      ) : null}
    </>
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

function BuildChoices({
  images,
  draft,
  searching,
  onBuild,
}: {
  readonly images: ReadonlyArray<Schemas["Build"]>;
  readonly draft: Draft;
  readonly searching: boolean;
  readonly onBuild: (build: Schemas["Build"]) => void;
}) {
  const now = useNow();
  const [expanded, setExpanded] = useState(false);
  const selected = images.findIndex((each) => draft.source === "build" && draft.build === each.id);
  const visible =
    expanded || searching || images.length <= 8 || selected >= 6 ? images : images.slice(0, 6);

  return (
    <Group
      title="Git builds"
      hint={
        visible.length < images.length ? (
          <Button
            size="sm"
            variant="outline"
            className="pointer-coarse:h-10"
            onClick={() => setExpanded(true)}
          >
            Show all {images.length}
          </Button>
        ) : undefined
      }
    >
      {visible.map((build) => (
        <Choice
          key={build.id}
          tone="build"
          title={sourceName(build.repository)}
          detail={
            <span className="flex min-w-0 gap-2">
              <span className="truncate">{build.ref}</span>
              {build.commit ? <span className="shrink-0">{shortCommit(build.commit)}</span> : null}
              <span className="ml-auto shrink-0 font-sans">
                {formatRelative(build.createdAt, now)}
              </span>
            </span>
          }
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
    </Group>
  );
}

interface Reads {
  readonly recipes: RemoteData<ReadonlyArray<Schemas["Recipe"]>>;
  readonly builds: RemoteData<ReadonlyArray<Schemas["Build"]>>;
  readonly buildList: Capability;
  /** Whether this person may run an image or a build in this project (`unit.custom`). */
  readonly custom: Capability;
}

function SourceErrors({ custom, recipes, builds, buildList }: Reads) {
  return (
    <>
      {custom.state === "failed" ? (
        <ProblemBanner
          title="Could not check which sources you can use"
          error={custom.error}
          onRetry={custom.retry}
        />
      ) : null}
      {recipes.state === "failed" ? (
        <ProblemBanner
          title="Could not load recipes"
          error={recipes.error}
          onRetry={recipes.retry}
        />
      ) : null}
      {custom.allowed && buildList.state === "failed" ? (
        <ProblemBanner
          title="Could not check build access"
          error={buildList.error}
          onRetry={buildList.retry}
        />
      ) : null}
      {custom.allowed && buildList.allowed && builds.state === "failed" ? (
        <ProblemBanner title="Could not load builds" error={builds.error} onRetry={builds.retry} />
      ) : null}
    </>
  );
}

const optionsOf = ({ recipes, custom, builds, buildList }: Reads, query: string) => {
  const presets = custom.allowed
    ? APP_PRESETS.filter((preset) => matches(query, preset.title, preset.description, preset.image))
    : [];
  const image = custom.allowed && matches(query, "Custom image", "Docker", "Container registry");
  const games = (dataOf(recipes) ?? []).filter((recipe) => matchesRecipe(recipe, query));
  const images =
    custom.allowed && buildList.allowed
      ? (dataOf(builds) ?? []).filter(
          (build) =>
            (isDeployable(build) || isActive(build.state)) &&
            matches(query, build.repository, build.ref, build.commit ?? ""),
        )
      : [];
  const searching = query.trim() !== "";
  const loading =
    recipes.state === "loading" ||
    custom.state === "checking" ||
    (custom.allowed &&
      (buildList.state === "checking" || (buildList.allowed && builds.state === "loading")));
  const noMatches =
    searching && !loading && !image && !presets.length && !games.length && !images.length;

  return { image, presets, games, images, searching, loading, noMatches };
};

const includesDraft = (options: ReturnType<typeof optionsOf>, draft: Draft) => {
  switch (draft.source) {
    case "image":
      return options.image;
    case "recipe":
      return options.games.some((game) => game.latestRevision.id === draft.recipe);
    case "preset":
      return options.presets.some((preset) => preset.id === draft.preset);
    case "build":
      return options.images.some((build) => build.id === draft.build);
  }
};

/** A search that hides the selected source must not silently advance with it. */
export const useSourceFilter = (reads: Reads, draft: Draft) => {
  const [query, setQuery] = useState("");
  const options = optionsOf(reads, query);
  const hidden = options.searching && !includesDraft(options, draft);
  return { ...options, query, setQuery, reads, hidden };
};

function SourceToolbar({
  org,
  project,
  filter,
  picked,
  onImage,
}: {
  readonly org: string;
  readonly project: string;
  readonly filter: ReturnType<typeof useSourceFilter>;
  readonly picked: boolean;
  readonly onImage: () => void;
}) {
  const {
    query,
    setQuery,
    image,
    searching,
    reads: { custom },
  } = filter;
  return (
    <div className="flex flex-wrap items-center gap-2 md:any-pointer-coarse:gap-y-3">
      <QuickFilter
        label={custom.allowed ? "Find a source" : "Find a recipe"}
        value={query}
        onChange={setQuery}
        className="basis-full @xl/form:mr-auto @xl/form:max-w-80 @xl/form:flex-1"
      />
      {image ? (
        <label
          className={cn(
            "touch-target relative flex h-8 items-center justify-center gap-2 rounded-lg border px-2.5 text-sm font-medium whitespace-nowrap has-focus-visible:ring-2 has-focus-visible:ring-ring max-md:h-10 @max-xl/form:grow",
            picked ? "border-brand/60 bg-brand/5" : "hover:bg-muted/50",
          )}
        >
          <input
            type="radio"
            name="new-server-source"
            className="absolute inset-0 size-full cursor-pointer opacity-0"
            checked={picked}
            onChange={onImage}
          />
          {picked ? (
            <Icon name="check" className="size-4 text-brand" />
          ) : (
            <Box className="size-4" />
          )}
          Custom image
        </label>
      ) : null}
      {custom.allowed && !searching ? <BuildButton org={org} project={project} /> : null}
    </div>
  );
}

export function SourceStep({
  org,
  project,
  filter,
  portsReady,
  recipesOnly,
  admin,
  draft,
  onRecipe,
  onPreset,
  onImage,
  onBuild,
}: {
  readonly filter: ReturnType<typeof useSourceFilter>;
  readonly org: string;
  readonly project: string;
  readonly portsReady: boolean;
  /** The organisation's policy only runs recipes. */
  readonly recipesOnly: boolean;
  readonly admin: boolean;
  readonly draft: Draft;
  readonly onRecipe: (recipe: Schemas["Recipe"]) => void;
  readonly onPreset: (preset: AppPreset) => void;
  readonly onImage: () => void;
  readonly onBuild: (build: Schemas["Build"]) => void;
}) {
  const { recipes, custom } = filter.reads;
  if (recipes.state === "empty" && custom.state === "denied")
    return <NoRecipes org={org} admin={admin} />;
  const { setQuery, presets, games, images, loading, noMatches, searching } = filter;
  return (
    <div className="flex flex-col gap-5">
      <SourceToolbar
        org={org}
        project={project}
        filter={filter}
        picked={draft.source === "image"}
        onImage={onImage}
      />
      <SourceErrors {...filter.reads} />
      {games.length ? (
        <Group
          title="Game servers"
          hint={
            !portsReady
              ? "Checking available ports…"
              : recipesOnly
                ? "This organisation only runs recipes"
                : undefined
          }
        >
          {games.map((recipe) => (
            <Choice
              key={recipe.id}
              recipe={recipe}
              disabled={!portsReady}
              title={recipe.name}
              detail={<RecipeResources profile={profileOf(recipe.latestRevision)} />}
              picked={draft.source === "recipe" && draft.recipe === recipe.latestRevision.id}
              onPick={() => onRecipe(recipe)}
            />
          ))}
        </Group>
      ) : null}
      {presets.length ? (
        <Group compact title="Apps and services">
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
        </Group>
      ) : null}
      {images.length > 0 ? (
        <BuildChoices images={images} draft={draft} searching={searching} onBuild={onBuild} />
      ) : null}
      {loading ? <Spinner className="text-muted-foreground" /> : null}
      {noMatches ? (
        <EmptyState
          icon="search"
          title="No matching sources"
          action={
            <Button size="sm" onClick={() => setQuery("")}>
              Clear filter
            </Button>
          }
        />
      ) : null}
    </div>
  );
}
