import { Access, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { ReadState } from "../account/shared/ReadState.ts";
import { settingsForm, thenRefetched } from "../account/shared/settingsForm.ts";
import { ListRecipes } from "../api/queries.ts";
import { RetryReads } from "../api/refetch.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { SetRecipePolicy } from "../api/sharedQueries.ts";
import { Callout } from "../ui/Callout.ts";
import { FoldPanel } from "../ui/Fold.ts";
import { CheckboxControl, MORE_ROWS, Pills, SwitchRow, ValueRow, WideRow } from "../ui/FormRows.ts";
import {
  allowedCount,
  allowedWords,
  ONLY_RECIPES,
  policyDraftOf,
  withChosenRecipes,
  withRecipeToggled,
} from "./recipePolicyDraft.ts";

const ONLY_LABEL = "Only run recipes";
const ALLOWED_LABEL = "Allowed recipes";

const ChoicesMessage = UiSchema.TaggedEnum({
  PickedAllowed: { chosen: Schema.Boolean, every: Schema.Array(Ids.RecipeId) },
  ToggledRecipe: { recipe: Ids.RecipeId },
  ClickedRetry: {},
});

const ChoicesEvents = UiSchema.TaggedEnum({ Changed: { policy: Access.RecipePolicy } });

const RecipeChoices = Html.component({
  name: "RecipeChoices",
  props: Schema.Struct({ policy: Access.RecipePolicy, disabled: Schema.Boolean }),
  model: Schema.Struct({}),
  message: ChoicesMessage,
  events: ChoicesEvents,
  queries: { recipes: { query: ListRecipes, args: () => ({ query: {} }) } },
}).make({
  init: () => ({}),
  update: {
    PickedAllowed: ($, { chosen, every }) =>
      $.emit(
        ChoicesEvents.Changed({
          policy: chosen
            ? withChosenRecipes($.props.policy, every)
            : { ...$.props.policy, allowedRecipeIds: null },
        }),
      ),
    ToggledRecipe: ($, { recipe }) =>
      $.emit(ChoicesEvents.Changed({ policy: withRecipeToggled($.props.policy, recipe) })),
    ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)),
  },
  view: (h) => {
    const { policy, disabled } = h.props;
    const { allowedRecipeIds: chosen } = policy;
    const every = retainedQueryValue(h.queries.recipes)?.recipes.map(({ id }) => id) ?? null;
    return h.div.class(MORE_ROWS).children(
      ValueRow(h, {
        key: "allowed",
        label: ALLOWED_LABEL,
        description:
          chosen === null
            ? "New servers may run any recipe on this node, including ones added later."
            : "New servers may run only the recipes ticked below.",
        children: [
          Pills(h, {
            key: "allowed",
            label: ALLOWED_LABEL,
            reveals: true,
            value: chosen === null ? "all" : "chosen",
            items: [
              { value: "all", label: "All recipes" },
              { value: "chosen", label: "Chosen recipes", disabled: every === null },
            ],
            disabled,
            onPick: (value) =>
              ChoicesMessage.PickedAllowed({ chosen: value === "chosen", every: every ?? [] }),
          }),
        ],
      }),
      FoldPanel(h, {
        key: "recipes",
        open: chosen !== null,
        children: [
          WideRow(h, {
            className: "border-t",
            children: [
              h.div.class("contents").children(
                ReadState(h, {
                  result: h.queries.recipes,
                  what: "the recipes",
                  onRetry: ChoicesMessage.ClickedRetry(),
                  children: ({ recipes }) => [
                    Arr.isReadonlyArrayNonEmpty(recipes)
                      ? h.ul
                          .class("grid gap-x-2 gap-y-1 sm:grid-cols-2")
                          .attr("aria-label", "Recipes")
                          .children(
                            recipes.map((recipe) =>
                              h.li
                                .key(recipe.id)
                                .class(
                                  "flex min-h-7 min-w-0 items-center gap-2.5 pointer-coarse:min-h-11",
                                )
                                .children(
                                  CheckboxControl(h, {
                                    key: recipe.id,
                                    label: recipe.name,
                                    checked: chosen?.includes(recipe.id) === true,
                                    disabled,
                                    onToggle: () =>
                                      ChoicesMessage.ToggledRecipe({ recipe: recipe.id }),
                                  }),
                                  h.span
                                    .class("min-w-0 text-sm wrap-anywhere")
                                    .attr("aria-hidden", "true")
                                    .children(recipe.name),
                                ),
                            ),
                          )
                      : h.p
                          .class("text-sm text-muted-foreground")
                          .children("There are no recipes on this node yet."),
                  ],
                }),
              ),
              chosen?.length === 0
                ? Callout(h, {
                    tone: "warning",
                    title: "Nobody here can create a server from a recipe",
                  })
                : null,
            ],
          }),
        ],
      }),
    );
  },
});

export const RecipePolicyForm = settingsForm({
  name: "RecipePolicyForm",
  what: "Recipes",
  done: "Recipe policy saved",
  saved: Access.Organisation,
  draft: Access.RecipePolicy,
  seed: ({ recipePolicy }) => policyDraftOf(recipePolicy),
  words: { recipesOnly: "recipes only", allowedRecipeIds: "the allowed recipes" },
  save: ({ id, revision }, policy) =>
    SetRecipePolicy.make({ params: { orgId: id }, payload: { ...policy, revision } }).pipe(
      thenRefetched,
    ),
  rows: (h, { draft, disabled, edit }) => [
    SwitchRow(h, {
      key: "only",
      label: ONLY_LABEL,
      description: ONLY_RECIPES,
      checked: draft.recipesOnly,
      disabled,
      onToggle: (recipesOnly) => edit({ recipesOnly }),
    }),
    RecipeChoices(h, {
      key: "choices",
      props: { policy: draft, disabled },
      onEmit: { Changed: ({ policy }) => edit(policy) },
    }),
  ],
});

export const RecipePolicyFacts = Html.component({
  name: "RecipePolicyFacts",
  props: Schema.Struct({ organisation: Access.Organisation }),
  model: Schema.Struct({}),
  message: Schema.Never,
  queries: {
    recipes: {
      query: ListRecipes,
      args: ({ props }) => ({ query: { organisationId: props.organisation.id } }),
    },
  },
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) => {
    const { recipePolicy: policy } = h.props.organisation;
    const allowed = retainedQueryValue(h.queries.recipes)?.recipes ?? null;
    const naming = allowed === null && (policy.allowedRecipeIds?.length ?? 0) > 0;
    const names = new Map(allowed?.map(({ id, name }) => [id, name] as const));
    return h.div.class("contents").children(
      ValueRow(h, {
        key: "only",
        label: ONLY_LABEL,
        description: ONLY_RECIPES,
        children: [policy.recipesOnly ? "On" : "Off"],
      }),
      ValueRow(h, {
        key: "allowed",
        label: ALLOWED_LABEL,
        description: naming ? "…" : allowedWords(policy, names),
        children: [allowedCount(policy)],
      }),
    );
  },
});
