import { Box, Database, GitBranch, Globe, Layers } from "lucide-react";
import { useState, type ReactNode } from "react";

import { isActive, isDeployable } from "../api/builds.ts";
import type { Capability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { dataOf, type Failure, type RemoteData } from "../api/remote.ts";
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
      <button
        type="button"
        disabled={disabled}
        aria-current={picked ? "true" : undefined}
        onClick={onPick}
        className={cn(
          "flex w-full min-w-0 items-center gap-2.5 rounded-lg px-2 py-2 text-left focus-ring transition-colors disabled:cursor-not-allowed disabled:opacity-60 pointer-coarse:min-h-11",
          picked ? "bg-brand/10" : "enabled:hover:bg-muted/60 enabled:active:bg-muted/60",
        )}
      >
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
      </button>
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

/** Older usable builds the picker has yet to load. */
interface OlderBuilds {
  readonly more: boolean;
  readonly loading: boolean;
  /** Why the last page asked for did not come. */
  readonly error: unknown;
  readonly load: () => void;
}

function LoadOlder({ older }: { readonly older: OlderBuilds }) {
  return (
    <Button
      size="sm"
      variant="outline"
      className="pointer-coarse:h-10"
      loading={older.loading}
      onClick={older.load}
    >
      Load older builds
    </Button>
  );
}

function BuildChoices({
  images,
  older,
  draft,
  searching,
  onBuild,
}: {
  readonly images: ReadonlyArray<Schemas["Build"]>;
  readonly older: OlderBuilds;
  readonly draft: Draft;
  readonly searching: boolean;
  readonly onBuild: (build: Schemas["Build"]) => void;
}) {
  const now = useNow();
  const [expanded, setExpanded] = useState(false);
  const selected = images.findIndex((each) => draft.source === "build" && draft.build === each.id);
  const visible =
    expanded || searching || images.length <= 8 || selected >= 6 ? images : images.slice(0, 6);
  const shown = visible.length === images.length;

  return (
    <Group
      title="Git builds"
      hint={
        !shown ? (
          <Button
            size="sm"
            variant="outline"
            className="pointer-coarse:h-10"
            onClick={() => setExpanded(true)}
          >
            {older.more ? `Show ${images.length} loaded` : `Show all ${images.length}`}
          </Button>
        ) : older.more && older.error === null ? (
          <LoadOlder older={older} />
        ) : undefined
      }
    >
      <ProblemBanner
        title="Could not load older builds"
        error={older.error}
        onRetry={older.load}
        retrying={older.loading}
        className="col-span-full mx-2 mb-1"
      />
      {images.length === 0 ? (
        <p className="col-span-full px-2 text-sm text-muted-foreground">
          None of the builds loaded so far match.
        </p>
      ) : null}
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
  readonly older: OlderBuilds;
  /** The read of the build a draft names, when it failed short of a refusal. */
  readonly drafted: Failure | null;
  readonly buildList: Capability;
  readonly createBuild: Capability;
  /** Whether this person may run an image or a build in this project (`unit.custom`). */
  readonly custom: Capability;
}

function SourceErrors({ custom, recipes, builds, buildList, drafted }: Reads) {
  return (
    <>
      {drafted !== null ? (
        <ProblemBanner
          title="Could not check the selected build"
          error={drafted.error}
          onRetry={drafted.retry}
        />
      ) : null}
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

const optionsOf = (
  { recipes, custom, builds, buildList, createBuild, older }: Reads,
  query: string,
) => {
  const presets = custom.allowed
    ? APP_PRESETS.filter((preset) => matches(query, preset.title, preset.description, preset.image))
    : [];
  const image = custom.allowed && matches(query, "Custom image", "Docker", "Container registry");
  const git =
    custom.allowed && createBuild.allowed && matches(query, "Git repository", "New build");
  const matched = (dataOf(recipes) ?? []).filter((recipe) => matchesRecipe(recipe, query));
  const isApp = (recipe: Schemas["Recipe"]) => profileOf(recipe.latestRevision).kind === "app";
  const games = matched.filter((recipe) => !isApp(recipe));
  const apps = matched.filter(isApp);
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
  // While older builds are left to load, a search that missed says so beside them, not as none.
  const olderToSearch = searching && custom.allowed && older.more;
  const noMatches =
    searching &&
    !olderToSearch &&
    !loading &&
    !git &&
    !image &&
    !presets.length &&
    !games.length &&
    !apps.length &&
    !images.length;

  return {
    image,
    git,
    presets,
    games,
    apps,
    images,
    searching,
    loading,
    noMatches,
    olderToSearch,
  };
};

export const useSourceFilter = (reads: Reads) => {
  const [query, setQuery] = useState("");
  const options = optionsOf(reads, query);
  return { ...options, query, setQuery, reads };
};

function SourceToolbar({
  onGit,
  filter,
  picked,
  onImage,
}: {
  readonly onGit: () => void;
  readonly filter: ReturnType<typeof useSourceFilter>;
  readonly picked: boolean;
  readonly onImage: () => void;
}) {
  const {
    query,
    setQuery,
    image,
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
      {image || filter.git ? (
        // Equal columns, so the pair lines up however long either label is.
        <div className="grid auto-cols-fr grid-flow-col gap-2 @max-xl/form:grow">
          {image ? (
            <Button
              aria-current={picked ? "true" : undefined}
              className={cn(
                "touch-target max-md:h-10",
                picked && "border-brand/60 bg-brand/5 dark:border-brand/60 dark:bg-brand/5",
              )}
              onClick={onImage}
            >
              {picked ? <Icon name="check" className="text-brand" /> : <Box />}
              Custom image
            </Button>
          ) : null}
          {filter.git ? (
            <Button className="touch-target max-md:h-10" onClick={onGit}>
              <GitBranch /> Git repository
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function RecipeGroups({
  games,
  apps,
  portsReady,
  recipesOnly,
  draft,
  onRecipe,
}: {
  readonly games: ReadonlyArray<Schemas["Recipe"]>;
  readonly apps: ReadonlyArray<Schemas["Recipe"]>;
  readonly portsReady: boolean;
  readonly recipesOnly: boolean;
  readonly draft: Draft;
  readonly onRecipe: (recipe: Schemas["Recipe"]) => void;
}) {
  const choice = (recipe: Schemas["Recipe"]) => (
    <Choice
      key={recipe.id}
      recipe={recipe}
      disabled={!portsReady}
      title={recipe.name}
      detail={<RecipeResources profile={profileOf(recipe.latestRevision)} />}
      picked={draft.source === "recipe" && draft.recipe === recipe.latestRevision.id}
      onPick={() => onRecipe(recipe)}
    />
  );
  const hint = recipesOnly ? "This organisation only runs recipes" : undefined;
  return (
    <>
      {games.length ? (
        <Group title="Game servers" hint={portsReady ? hint : "Checking available ports…"}>
          {games.map(choice)}
        </Group>
      ) : null}
      {apps.length ? <Group title="App recipes">{apps.map(choice)}</Group> : null}
    </>
  );
}

export function SourceStep({
  org,
  filter,
  portsReady,
  recipesOnly,
  admin,
  draft,
  decided,
  onRecipe,
  onPreset,
  onImage,
  onBuild,
  onGit,
}: {
  readonly onGit: () => void;
  readonly filter: ReturnType<typeof useSourceFilter>;
  readonly org: string;
  readonly portsReady: boolean;
  /** The organisation's policy only runs recipes. */
  readonly recipesOnly: boolean;
  readonly admin: boolean;
  readonly draft: Draft;
  /** Whether the draft holds a source someone chose; the empty one only defaults to an image. */
  readonly decided: boolean;
  readonly onRecipe: (recipe: Schemas["Recipe"]) => void;
  readonly onPreset: (preset: AppPreset) => void;
  readonly onImage: () => void;
  readonly onBuild: (build: Schemas["Build"]) => void;
}) {
  const { recipes, custom } = filter.reads;
  if (recipes.state === "empty" && custom.state === "denied")
    return <NoRecipes org={org} admin={admin} />;
  const { setQuery, presets, games, apps, images, loading, noMatches, searching, olderToSearch } =
    filter;
  return (
    <div className="flex flex-col gap-5">
      <SourceToolbar
        onGit={onGit}
        filter={filter}
        picked={decided && draft.source === "image"}
        onImage={onImage}
      />
      <SourceErrors {...filter.reads} />
      <RecipeGroups
        games={games}
        apps={apps}
        portsReady={portsReady}
        recipesOnly={recipesOnly}
        draft={draft}
        onRecipe={onRecipe}
      />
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
      {images.length > 0 || olderToSearch ? (
        <BuildChoices
          images={images}
          older={filter.reads.older}
          draft={draft}
          searching={searching}
          onBuild={onBuild}
        />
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
