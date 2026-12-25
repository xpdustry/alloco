import { type Catalog, Ids } from "@alloco/contract";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { ListRecipes } from "../api/queries.ts";
import { RetryReads } from "../api/refetch.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { CheckAccess } from "../api/sharedQueries.ts";
import { OpenPath } from "../navigation/Navigation.ts";
import { paths, RecipeOrigin } from "../navigation/routes.ts";
import { accessGate, checksOf } from "../projects/decisionGates.ts";
import { PendingBlock } from "../projects/formFields.ts";
import { projectsRecipesLayer } from "../projects/projectsRecipesApi.ts";
import { Button, PlainButton, ROUND } from "../ui/Button.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { EmptyState } from "../ui/EmptyState.ts";
import { FilterField } from "../ui/FilterField.ts";
import { Group } from "../ui/Group.ts";
import { Icon } from "../ui/Icons.ts";
import { Link } from "../ui/Link.ts";
import { ListCount } from "../ui/ListCount.ts";
import { Menu } from "../ui/Menu.ts";
import { Page } from "../ui/Page.ts";
import { RecipeTile } from "../ui/recipeIcons.ts";
import { Moment } from "../ui/RelativeTime.ts";
import { SelectField } from "../ui/SelectField.ts";
import { Viewport } from "../ui/Viewport.ts";
import { DeleteRecipeDialog } from "./DeleteRecipeDialog.ts";
import { DeployNotice, DeployRecipe } from "./DeployRecipe.ts";
import {
  filterRecipes,
  RECIPE_FILTERS,
  recipeCategory,
  RecipeFilter,
} from "./recipeCatalogView.ts";
import { revisionFacts } from "./recipeFacts.ts";
import { RecipeResources } from "./RecipeResources.ts";

const RecipeRef = Schema.Struct({ recipeId: Ids.RecipeId, name: Schema.String });

const RecipeCatalogMessage = UiSchema.TaggedEnum({
  UpdatedSearch: { search: Schema.String },
  PressedEnter: { first: Schema.NullOr(Ids.RecipeId) },
  PickedFilter: { filter: RecipeFilter },
  ClearedFilters: {},
  ClickedNew: {},
  PickedAction: { action: Schema.String, recipe: RecipeRef },
  ClosedDialog: {},
  ClickedRetry: {},
});
type RecipeCatalogMessage = typeof RecipeCatalogMessage.Type;

const openPath = (to: string) => OpenPath.make({ to }).pipe(Command.asNoop);

const RecipeRow = (
  h: Html.H<RecipeCatalogMessage>,
  recipe: Catalog.Recipe,
  options: { readonly orgId: Ids.OrgId | null; readonly mayWrite: boolean },
) => {
  const { latestRevision } = recipe;
  const facts = revisionFacts(latestRevision);
  const description = facts?.description || facts?.image || recipe.slug;
  return h.li
    .key(recipe.id)
    .class(
      "relative grid min-w-0 grid-cols-label-value items-center gap-x-1.5 gap-y-2 border-t px-4 py-3 transition-colors first:border-t-0 focus-within:bg-muted/40 hover:bg-muted/40 @xs:gap-x-3 @4xl:row-span-3 @4xl:grid-rows-subgrid @4xl:px-4 @4xl:py-5 @4xl:odd:last:rule-after-x @4xl:even:border-l @4xl:nth-2:border-t-0 @4xl:even:nth-last-2:rule-after-y",
    )
    .attr("data-recipe", recipe.id)
    .children(
      h.div
        .key("name")
        .class("flex min-w-0 items-center gap-2 @xs:gap-3")
        .children(
          RecipeTile(h, recipe, facts?.icon ?? null),
          h.div
            .class("min-w-0")
            .children(
              Link(h, paths.recipe(recipe.id))
                .class(
                  "block truncate text-sm font-semibold outline-none after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset @max-xl:line-clamp-2 @max-xl:wrap-anywhere @max-xl:whitespace-normal desk:font-medium",
                )
                .children(recipe.name),
              h.div
                .class("hidden gap-2 text-xs text-muted-foreground @4xl:flex")
                .children(
                  h.span(`Revision ${latestRevision.number}`),
                  Moment(h, { key: "time", props: { at: latestRevision.createdAt } }),
                ),
              h.span
                .class("hidden truncate text-xs text-muted-foreground @xl:@max-4xl:block")
                .children(description),
            ),
        ),
      h.span
        .key("description")
        .class(
          "col-span-2 row-start-2 line-clamp-2 text-xs wrap-anywhere text-muted-foreground @xl:@max-4xl:hidden @4xl:my-1 phone:leading-4.5",
        )
        .children(description),
      facts === null
        ? null
        : RecipeResources(
            h,
            facts,
            "col-span-2 row-start-3 gap-x-4 @xl:@max-4xl:row-start-2 @xl:@max-4xl:pl-12 @4xl:gap-x-5 phone:justify-between",
          ).key("resources"),
      h.div
        .key("actions")
        .class(
          "relative col-start-2 row-start-1 flex items-center justify-end gap-1 text-foreground @max-sm:gap-0",
        )
        .children(
          DeployRecipe(h, {
            key: "deploy",
            props: {
              orgId: options.orgId,
              recipeId: recipe.id,
              name: recipe.name,
              look: "row",
              blocked: null,
            },
          }),
          options.mayWrite
            ? Menu(h, {
                key: "more",
                props: {
                  endsRow: true,
                  label: `Actions for ${recipe.name}`,
                  entries: [
                    { value: "edit", label: "Edit", icon: "edit" },
                    { value: "duplicate", label: "Duplicate", icon: "copy" },
                    {
                      value: "delete",
                      label: "Delete",
                      icon: "trash",
                      danger: true,
                      separated: true,
                    },
                  ],
                },
                onEmit: {
                  Picked: ({ value }) =>
                    RecipeCatalogMessage.PickedAction({
                      action: value,
                      recipe: { recipeId: recipe.id, name: recipe.name },
                    }),
                },
              })
            : null,
        ),
    );
};

type H = Html.H<RecipeCatalogMessage>;

const NewRecipe = (h: H) =>
  Button(h, {
    variant: "default",
    onPress: RecipeCatalogMessage.ClickedNew(),
    children: [Icon(h, "plus"), "New recipe"],
  });

const NewRecipeRound = (h: H) =>
  PlainButton(h)
    .class(ROUND)
    .attrs({ "aria-label": "New recipe" })
    .on("click", RecipeCatalogMessage.ClickedNew())
    .children(Icon(h, "plus"));

const Category = (
  h: H,
  kinds: ReadonlySet<string>,
  filter: (typeof RECIPE_FILTERS)[number]["value"],
) =>
  h.div
    .key("category")
    .class("w-34 shrink-0")
    .children(
      SelectField(h, {
        key: "category",
        props: {
          label: "Category",
          labelLook: "hidden",
          value: filter,
          options: RECIPE_FILTERS.filter(({ value }) => value === "all" || kinds.has(value)),
        },
        onEmit: {
          Picked: ({ value }) =>
            RecipeCatalogMessage.PickedFilter({
              filter: RECIPE_FILTERS.find((each) => each.value === value)?.value ?? "all",
            }),
        },
      }),
    );

const RecipeCatalogScreenNoDeps = Html.component({
  name: "RecipeCatalogScreen",
  props: Schema.Struct({ orgId: Schema.NullOr(Ids.OrgId) }),
  model: Schema.Struct({
    search: Schema.String,
    filter: RecipeFilter,
    deleting: Schema.NullOr(RecipeRef),
  }),
  message: RecipeCatalogMessage,
  reads: { viewport: Viewport },
  queries: {
    recipes: { query: ListRecipes, args: () => ({ query: {} }) },
    access: {
      query: CheckAccess,
      args: () => checksOf([{ action: "recipe.write", targets: {} }]),
    },
  },
}).make({
  init: () => ({ search: "", filter: "all", deleting: null }),
  update: {
    UpdatedSearch: ($, { search }) => $.evolve({ search }),
    PressedEnter: ($, { first }) =>
      first === null || $.model.search.trim() === ""
        ? $.model
        : $.run(openPath(paths.recipe(first))),
    PickedFilter: ($, { filter }) => $.evolve({ filter }),
    ClearedFilters: ($) => $.evolve({ search: "", filter: "all" }),
    ClickedNew: ($) => $.run(openPath(paths.newRecipe())),
    PickedAction: ($, { action, recipe }) =>
      action === "delete"
        ? $.evolve({ deleting: recipe })
        : $.run(
            openPath(
              action === "duplicate"
                ? paths.newRecipe(RecipeOrigin.Copy({ recipeId: recipe.recipeId }))
                : paths.recipe(recipe.recipeId),
            ),
          ),
    ClosedDialog: ($) => $.evolve({ deleting: null }),
    ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)),
  },
  view: (h, model) => {
    const { orgId } = h.props;
    const read = h.queries.recipes;
    const recipes = retainedQueryValue(read)?.recipes ?? null;
    const mayWrite = accessGate(h.queries.access, 0).allowed;
    const kinds = new Set((recipes ?? []).map(recipeCategory));
    const filter =
      model.filter !== "all" && kinds.size > 1 && kinds.has(model.filter) ? model.filter : "all";
    const shown = filterRecipes(recipes ?? [], model.search, filter);
    const total = recipes?.length ?? 0;
    const content = () => {
      if (recipes === null)
        return AsyncResult.isFailure(read) ? null : PendingBlock(h, "Loading recipes");
      if (recipes.length === 0)
        return EmptyState(h, {
          icon: "file",
          title: "No recipes yet",
          description: mayWrite
            ? "Add a recipe to reuse a server configuration."
            : "Ask a node admin to make a recipe available.",
        });
      return Group(h, {
        id: h.id("recipes"),
        className: "@container",
        toolbar: [
          FilterField(h, {
            label: "Search recipes",
            placeholder: "Find a recipe",
            value: model.search,
            onUpdate: (search) => RecipeCatalogMessage.UpdatedSearch({ search }),
            onEnter: RecipeCatalogMessage.PressedEnter({ first: shown[0]?.id ?? null }),
          }),
          kinds.size > 1 ? Category(h, kinds, filter) : null,
          ListCount(
            h,
            { shown: shown.length, total, one: "recipe", many: "recipes" },
            "ml-1 @max-md/group:sr-only",
          ).key("count"),
        ],
        children: [
          shown.length === 0
            ? EmptyState(h, {
                icon: "search",
                title: "No matching recipes",
                action: [
                  Button(h, {
                    onPress: RecipeCatalogMessage.ClearedFilters(),
                    children: ["Clear filters"],
                  }),
                ],
              })
            : h.ul
                .key("recipes")
                .class("grid @4xl:grid-cols-2")
                .children(shown.map((recipe) => RecipeRow(h, recipe, { orgId, mayWrite }))),
        ],
      });
    };
    return Page(h, {
      shell: h.reads.viewport.shell,
      title: "Recipes",
      actions: [mayWrite ? NewRecipe(h) : null],
      phoneActions: [mayWrite ? NewRecipeRound(h) : null],
      children: [
        DeployNotice(h, { key: "deploy-notice", props: { orgId, recipeId: null } }),
        AsyncResult.isFailure(read)
          ? h.div.key("problem").children(
              ProblemBanner(h, {
                raised: false,
                error: read.cause,
                retry: { onPress: RecipeCatalogMessage.ClickedRetry(), pending: read.waiting },
              }),
            )
          : null,
        content(),
        model.deleting === null
          ? null
          : DeleteRecipeDialog(h, {
              key: `delete:${model.deleting.recipeId}`,
              props: model.deleting,
              onEmit: {
                Deleted: () => RecipeCatalogMessage.ClosedDialog(),
                Closed: () => RecipeCatalogMessage.ClosedDialog(),
              },
            }),
      ],
    });
  },
});

export const RecipeCatalogScreen = RecipeCatalogScreenNoDeps.pipe(
  Component.provide(projectsRecipesLayer),
);
