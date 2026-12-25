import type { Builds, Catalog, Ids } from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import * as Str from "effect/String";
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";

import type { Gate } from "../account/shared/accessGates.ts";
import { paths } from "../navigation/routes.ts";
import { filterRecipes } from "../recipes/recipeCatalogView.ts";
import { revisionFacts } from "../recipes/recipeFacts.ts";
import { RecipeResources } from "../recipes/RecipeResources.ts";
import { Badge } from "../ui/Badge.ts";
import { Button } from "../ui/Button.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { cn } from "../ui/cn.ts";
import { EmptyState } from "../ui/EmptyState.ts";
import { FilterField } from "../ui/FilterField.ts";
import { Hint } from "../ui/Hint.ts";
import { Icon, type IconName, Spinner } from "../ui/Icons.ts";
import { Link } from "../ui/Link.ts";
import type { Problem } from "../ui/problem.ts";
import { RecipeTile } from "../ui/recipeIcons.ts";
import { formatRelative } from "../ui/RelativeTime.ts";
import { APP_PRESETS, type AppPreset } from "./appPresets.ts";
import { BUILD_STATES, shortCommit, sourceName } from "./buildSourceView.ts";
import { isActiveBuild, isDeployableBuild } from "./buildStates.ts";
import type { ServerDraft } from "./createServerDraft.ts";

const TILES: Readonly<Record<AppPreset["tone"] | "build", readonly [IconName, string]>> = {
  web: ["globe", "bg-tone-web/12 text-tone-web"],
  service: ["layers", "bg-tone-service/12 text-tone-service"],
  build: ["git", "bg-muted text-muted-foreground"],
};

const MANY_BUILDS = 8;
const FIRST_BUILDS = 6;

export interface OlderBuilds {
  readonly more: boolean;
  readonly loading: boolean;
  /** Why the last page asked for did not come. */
  readonly problem: Problem | null;
}

/** A read that failed, to be shown with a way to ask again. */
export interface FailedSource {
  readonly title: string;
  readonly problem: Problem;
}

export interface SourceOptions<M> {
  readonly draft: ServerDraft;
  readonly orgId: Ids.OrgId;
  /** Whether someone chose the draft's source. The empty draft only defaults to an image. */
  readonly decided: boolean;
  readonly search: string;
  readonly expanded: boolean;
  readonly recipes: ReadonlyArray<Catalog.Recipe> | null;
  readonly builds: ReadonlyArray<Builds.Build>;
  readonly older: OlderBuilds;
  readonly loading: boolean;
  readonly failures: ReadonlyArray<FailedSource>;
  readonly retrying: boolean;
  readonly portsReady: boolean;
  readonly recipesOnly: boolean;
  readonly mayChooseRecipes: boolean;
  readonly custom: Gate;
  readonly createBuild: Gate;
  readonly on: {
    readonly search: (search: string) => M;
    readonly recipe: (recipeId: Ids.RecipeId) => M;
    readonly preset: (presetId: string) => M;
    readonly build: (build: Builds.Build) => M;
    readonly image: M;
    readonly git: M;
    readonly older: M;
    readonly expand: M;
    readonly retry: M;
  };
}

const matches = (search: string, ...texts: ReadonlyArray<string>) => {
  const needle = search.trim().toLowerCase();
  return Str.isEmpty(needle) || texts.some((text) => text.toLowerCase().includes(needle));
};

const Choice = <
  M,
  const T extends View.Children<M>,
  const D extends View.Children<M>,
  const B extends View.Children<M> = [],
>(
  h: Html.H<M>,
  options: {
    readonly key: string;
    readonly title: string;
    readonly about: string;
    readonly tile: T;
    readonly detail: D;
    readonly badge?: B;
    readonly compact?: boolean;
    readonly picked: boolean;
    readonly disabled?: boolean;
    readonly onPick: M;
  },
) => {
  const { compact = false, picked } = options;
  return Hint(h, {
    key: options.key,
    props: {
      text: `${options.title}. ${options.about}`,
      look: cn(
        "flex w-full min-w-0 items-center gap-2.5 rounded-lg px-2 py-2 text-left focus-ring transition-colors disabled:cursor-not-allowed disabled:opacity-60 pointer-coarse:min-h-11",
        picked ? "bg-brand/10" : "enabled:hover:bg-muted/60 enabled:active:bg-muted/60",
      ),
      attrs: {
        ...(picked ? { "aria-current": "true" } : {}),
        ...(options.disabled === true ? { disabled: "" } : {}),
      },
    },
    onEmit: { Pressed: () => options.onPick },
    slots: {
      content: [
        h.span.class("contents").children(options.tile),
        h.span
          .class("min-w-0 flex-1")
          .children(
            h.span
              .class("flex items-center gap-2")
              .children(
                h.span.class("truncate text-sm font-medium").children(options.title),
                h.span.class("contents").children(options.badge ?? []),
              ),
            h.span
              .class(
                "block truncate font-mono text-xs text-muted-foreground",
                compact && "@[17rem]/form:@max-sm/form:sr-only",
              )
              .children(options.detail),
          ),
        picked && !compact ? Icon(h, "check", "size-4 shrink-0 text-brand") : null,
      ],
    },
  });
};

const Tile = <M>(h: Html.H<M>, tone: keyof typeof TILES, picked: boolean) => {
  const [icon, look] = TILES[tone];
  return h.span
    .class("flex size-7 shrink-0 items-center justify-center rounded-md", look)
    .attr("aria-hidden", "true")
    .children(picked ? Icon(h, "check", "size-4 text-brand") : Icon(h, icon, "size-4"));
};

const Group = <M, const C extends View.Children<M>, const A extends View.Children<M> = []>(
  h: Html.H<M>,
  options: {
    readonly title: string;
    readonly aside?: A;
    readonly compact?: boolean;
    readonly children: C;
  },
) =>
  h.section
    .key(options.title)
    .class("flex flex-col gap-2")
    .children(
      h.div
        .class("flex items-center gap-3")
        .children(
          h.h3.class("text-sm font-medium").children(options.title),
          h.span.class("h-px flex-1 bg-border").attr("aria-hidden", "true"),
          h.span.class("contents text-xs text-muted-foreground").children(options.aside ?? []),
        ),
      h.div
        .class(
          "-mx-2 grid gap-x-3 gap-y-0.5 @sm/form:grid-cols-2 @3xl/form:grid-cols-3",
          options.compact === true && "@[17rem]/form:@max-sm/form:grid-cols-2",
        )
        .attrs({ role: "group", "aria-label": options.title })
        .children(options.children),
    );

const note = <M>(h: Html.H<M>, text: string) =>
  h.span.class("text-xs text-muted-foreground").children(text);

const RecipeGroup = <M>(
  h: Html.H<M>,
  options: SourceOptions<M>,
  title: string,
  recipes: ReadonlyArray<Catalog.Recipe>,
  hint: string | null,
) =>
  recipes.length === 0
    ? null
    : Group(h, {
        title,
        aside: [hint === null ? null : note(h, hint)],
        children: recipes.map((recipe) => {
          const facts = revisionFacts(recipe.latestRevision);
          return Choice(h, {
            key: `recipe-${recipe.id}`,
            title: recipe.name,
            about:
              facts === null
                ? "The panel could not read this recipe."
                : Str.isEmpty(facts.description)
                  ? facts.image
                  : facts.description,
            tile: [RecipeTile(h, recipe, facts?.icon ?? null, "size-9")],
            detail: [
              facts === null
                ? h.span.class("font-sans").children("Could not be read")
                : RecipeResources(h, facts),
            ],
            picked:
              options.draft.source === "recipe" &&
              options.draft.recipeRevisionId === recipe.latestRevision.id,
            disabled: !options.portsReady || facts === null,
            onPick: options.on.recipe(recipe.id),
          });
        }),
      });

const BuildGroup = <M>(
  h: Html.H<M>,
  options: SourceOptions<M>,
  builds: ReadonlyArray<Builds.Build>,
) => {
  const { draft, older, on } = options;
  const isPicked = (build: Builds.Build) => draft.source === "build" && draft.buildId === build.id;
  const whole =
    options.expanded ||
    Str.isNonEmpty(options.search.trim()) ||
    builds.length <= MANY_BUILDS ||
    builds.findIndex(isPicked) >= FIRST_BUILDS;
  const now = DateTime.nowUnsafe();
  return Group(h, {
    title: "Git builds",
    aside: [
      !whole
        ? Button(h, {
            onPress: on.expand,
            children: [older.more ? `Show ${builds.length} loaded` : `Show all ${builds.length}`],
          })
        : older.more && older.problem === null
          ? Button(h, {
              size: "sm",
              loading: older.loading,
              onPress: on.older,
              children: ["Load older builds"],
            })
          : null,
    ],
    children: [
      older.problem === null
        ? null
        : h.div
            .key("older-failed")
            .class("col-span-full mx-2 mb-1")
            .children(
              ProblemBanner(h, {
                title: "Could not load older builds",
                error: older.problem,
                retry: { onPress: on.older, pending: older.loading },
              }),
            ),
      builds.length === 0
        ? h.p
            .key("none")
            .class("col-span-full px-2 text-sm text-muted-foreground")
            .children("None of the builds loaded so far match.")
        : null,
      h.div
        .key("builds")
        .class("contents")
        .children(
          (whole ? builds : builds.slice(0, FIRST_BUILDS)).map((build) =>
            Choice(h, {
              key: `build-${build.id}`,
              title: sourceName(build.repository),
              about: `${build.ref}${build.commit === null ? "" : ` ${shortCommit(build.commit)}`}`,
              tile: [Tile(h, "build", false)],
              detail: [
                h.span
                  .class("flex min-w-0 gap-2")
                  .children(
                    h.span.class("truncate").children(build.ref),
                    build.commit === null
                      ? null
                      : h.span.class("shrink-0").children(shortCommit(build.commit)),
                    h.span
                      .class("ml-auto shrink-0 font-sans")
                      .children(formatRelative(build.createdAt, now)),
                  ),
              ],
              badge: [
                isActiveBuild(build.state)
                  ? Badge(h, { variant: BUILD_STATES[build.state].variant, size: "sm" }).children(
                      BUILD_STATES[build.state].label,
                    )
                  : null,
              ],
              picked: isPicked(build),
              disabled: !isDeployableBuild(build),
              onPick: on.build(build),
            }),
          ),
        ),
    ],
  });
};

const Toolbar = <M>(
  h: Html.H<M>,
  options: SourceOptions<M>,
  shown: { readonly image: boolean; readonly git: boolean },
) => {
  const picked = options.decided && options.draft.source === "image";
  return h.div
    .key("toolbar")
    .class("flex flex-wrap items-center gap-2 desk:pointer-coarse:gap-y-3")
    .children(
      FilterField(h, {
        label: options.custom.allowed ? "Find a source" : "Find a recipe",
        value: options.search,
        onUpdate: options.on.search,
        className: "basis-full @xl/form:mr-auto @xl/form:max-w-80 @xl/form:flex-1",
      }),
      shown.image || shown.git
        ? h.div
            .key("custom")
            .class("grid auto-cols-fr grid-flow-col gap-2 @max-xl/form:grow")
            .children(
              shown.image
                ? Button(h, {
                    className: cn(
                      "touch-target",
                      picked && "border-brand/60 bg-brand/5 dark:border-brand/60 dark:bg-brand/5",
                    ),
                    onPress: options.on.image,
                    children: [
                      Icon(h, picked ? "check" : "box", picked ? "text-brand" : undefined),
                      "Custom image",
                    ],
                  }).attr("aria-current", picked ? "true" : undefined)
                : null,
              shown.git
                ? Button(h, {
                    className: "touch-target",
                    onPress: options.on.git,
                    children: [Icon(h, "git"), "Git repository"],
                  })
                : null,
            )
        : null,
    );
};

export const ServerSourceStep = <M>(h: Html.H<M>, options: SourceOptions<M>) => {
  const { custom, draft, search, on } = options;
  if (options.recipes?.length === 0 && custom.state === "denied") {
    return EmptyState(h, {
      icon: "file",
      title: "No recipes to run here yet",
      description:
        "Servers in this organisation run from recipes, and none is available to it yet. The node admin adds recipes and chooses which ones each organisation can run.",
      action: options.mayChooseRecipes
        ? [
            Link(h, paths.organisation(options.orgId, "settings"))
              .class("text-sm underline")
              .children("Choose this organisation's recipes"),
          ]
        : [],
    });
  }
  const searching = Str.isNonEmpty(search.trim());
  const recipes = filterRecipes(options.recipes ?? [], search);
  const isApp = (recipe: Catalog.Recipe) => revisionFacts(recipe.latestRevision)?.kind === "app";
  const games = recipes.filter((recipe) => !isApp(recipe));
  const apps = recipes.filter(isApp);
  const presets = custom.allowed
    ? APP_PRESETS.filter(({ title, description, image }) =>
        matches(search, title, description, image),
      )
    : [];
  const builds = options.builds.filter(
    (build) =>
      (isDeployableBuild(build) || isActiveBuild(build.state)) &&
      matches(search, build.repository, build.ref, build.commit ?? ""),
  );
  const image = custom.allowed && matches(search, "Custom image", "Docker", "Container registry");
  const git =
    custom.allowed && options.createBuild.allowed && matches(search, "Git repository", "New build");
  const olderToSearch = searching && custom.allowed && options.older.more;
  const found = image || git || [presets, games, apps, builds].some((group) => group.length > 0);
  return h.div.class("flex flex-col gap-5").children(
    Toolbar(h, options, { image, git }),
    h.div
      .key("failures")
      .class("flex flex-col gap-3 empty:hidden")
      .children(
        options.failures.map(({ title, problem }) =>
          h.div.key(title).children(
            ProblemBanner(h, {
              title,
              error: problem,
              retry: { onPress: on.retry, pending: options.retrying },
            }),
          ),
        ),
      ),
    RecipeGroup(
      h,
      options,
      "Game servers",
      games,
      options.portsReady
        ? options.recipesOnly
          ? "This organisation only runs recipes"
          : null
        : "Checking available ports…",
    ),
    RecipeGroup(h, options, "App recipes", apps, null),
    presets.length === 0
      ? null
      : Group(h, {
          title: "Apps and services",
          compact: true,
          children: presets.map((preset) => {
            const picked = draft.source === "preset" && draft.presetId === preset.id;
            return Choice(h, {
              key: `preset-${preset.id}`,
              title: preset.title,
              about: preset.image,
              tile: [Tile(h, preset.tone, picked)],
              detail: [preset.image],
              compact: true,
              picked,
              onPick: on.preset(preset.id),
            });
          }),
        }),
    builds.length > 0 || olderToSearch ? BuildGroup(h, options, builds) : null,
    options.loading ? Spinner(h, "text-muted-foreground").key("loading") : null,
    searching && !found && !olderToSearch && !options.loading
      ? h.div.key("none").children(
          EmptyState(h, {
            icon: "search",
            title: "No matching sources",
            action: [Button(h, { size: "sm", onPress: on.search(""), children: ["Clear filter"] })],
          }),
        )
      : null,
  );
};
