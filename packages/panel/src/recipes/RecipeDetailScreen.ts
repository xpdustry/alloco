import { Catalog, Ids } from "@alloco/contract";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { RetryReads } from "../api/refetch.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { CheckAccess, GetRecipe } from "../api/sharedQueries.ts";
import { OpenPath } from "../navigation/Navigation.ts";
import { paths, RecipeOrigin, RecipeTab } from "../navigation/routes.ts";
import { accessGate, checksOf } from "../projects/decisionGates.ts";
import { PendingBlock } from "../projects/formFields.ts";
import { projectsRecipesLayer, UpdateRecipe } from "../projects/projectsRecipesApi.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { Gone } from "../ui/Gone.ts";
import { Menu } from "../ui/Menu.ts";
import { notice } from "../ui/notices.ts";
import { Page } from "../ui/Page.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { RecipeTile } from "../ui/recipeIcons.ts";
import { RelativeTime } from "../ui/RelativeTime.ts";
import { SectionNav } from "../ui/SectionNav.ts";
import { Viewport } from "../ui/Viewport.ts";
import { DeleteRecipeDialog } from "./DeleteRecipeDialog.ts";
import { DeployNotice, DeployRecipe } from "./DeployRecipe.ts";
import { RecipeDetailsDialog } from "./RecipeDetailsDialog.ts";
import { RecipeEditor } from "./RecipeEditor.ts";
import { revisionFacts } from "./recipeFacts.ts";
import { RecipeRevisionsTab } from "./RecipeRevisionsTab.ts";
import { draftOf, textAt } from "./recipeText.ts";

const Asking = Schema.Literals(["details", "delete"]);

const RecipeDetailMessage = UiSchema.TaggedEnum({
  PickedAction: { action: Schema.String },
  ClosedDialog: {},
  MovedDraft: { dirty: Schema.Boolean },
  Submitted: {
    recipe: Schema.toType(Catalog.Recipe),
    update: Schema.toType(Catalog.RecipeUpdate),
  },
  Saved: { recipe: Schema.toType(Catalog.Recipe) },
  Failed: { problem: Problem },
  UpdatedRecipe: { recipe: Schema.toType(Catalog.Recipe) },
  Reverted: { recipe: Schema.toType(Catalog.Recipe) },
  DeletedRecipe: {},
  ClickedRetry: {},
});

/** A recipe imported by an older CLI may have another ID in its YAML, which then stays. */
const slugsOf = ({ slug, latestRevision }: Catalog.Recipe) => [
  slug,
  textAt(draftOf(latestRevision.yaml).root, ["slug"]),
];

const newerOf = (read: Catalog.Recipe | null, saved: Catalog.Recipe | null) =>
  read === null || saved === null || saved.id !== read.id || saved.revision <= read.revision
    ? read
    : saved;

const KEEPS = "Existing servers keep their current revision until you switch them.";
const BUILT_IN =
  "Existing servers keep their current revision. This built-in recipe receives updates only while its YAML matches the version shipped with alloco.";

const RecipeDetailScreenNoDeps = Html.component({
  name: "RecipeDetailScreen",
  props: Schema.Struct({
    orgId: Schema.NullOr(Ids.OrgId),
    recipeId: Ids.RecipeId,
    tab: RecipeTab,
    revisionId: Schema.NullOr(Ids.RecipeRevisionId),
  }),
  model: Schema.Struct({
    asking: Schema.NullOr(Asking),
    dirty: Schema.Boolean,
    /** Counts reverts, each of which starts the editor over. */
    reverts: Schema.Finite,
    saving: Schema.Boolean,
    problem: Schema.NullOr(Problem),
    saved: Schema.NullOr(Schema.toType(Catalog.Recipe)),
  }),
  message: RecipeDetailMessage,
  reads: { viewport: Viewport },
  queries: {
    recipe: {
      query: GetRecipe,
      args: ({ props }) => ({ params: { recipeId: props.recipeId } }),
    },
    access: {
      query: CheckAccess,
      args: () => checksOf([{ action: "recipe.write", targets: {} }]),
    },
  },
}).make({
  init: () => ({
    asking: null,
    dirty: false,
    reverts: 0,
    saving: false,
    problem: null,
    saved: null,
  }),
  update: {
    PickedAction: ($, { action }) =>
      action === "duplicate"
        ? $.run(
            OpenPath.make({
              to: paths.newRecipe(RecipeOrigin.Copy({ recipeId: $.props.recipeId })),
            }).pipe(Command.asNoop),
          )
        : $.evolve({ asking: action === "delete" ? "delete" : "details" }),
    ClosedDialog: ($) => $.evolve({ asking: null }),
    MovedDraft: ($, { dirty }) => $.evolve({ dirty, problem: null }),
    Submitted: ($, { recipe, update }) =>
      $.model.saving
        ? $.model
        : $.evolve({ saving: true, problem: null }).run(
            UpdateRecipe.make({ recipeId: recipe.id, title: recipe.name, update }).pipe(
              Command.match({
                onSuccess: (saved) => RecipeDetailMessage.Saved({ recipe: saved }),
                onFailure: (error) => RecipeDetailMessage.Failed({ problem: problemOf(error) }),
              }),
            ),
          ),
    Saved: ($, { recipe }) =>
      $.evolve({ saving: false, saved: recipe }).send(
        ToastProvider,
        notice("success", `Saved as revision #${recipe.latestRevision.number}`),
      ),
    Failed: ($, { problem }) => $.evolve({ saving: false, problem }),
    UpdatedRecipe: ($, { recipe }) => $.evolve({ saved: recipe, asking: null }),
    Reverted: ($, { recipe }) =>
      $.evolve({ saved: recipe, dirty: false, reverts: (count) => count + 1 }),
    DeletedRecipe: ($) =>
      $.evolve({ asking: null, dirty: false, reverts: (count) => count + 1 }).run(
        OpenPath.make({ to: paths.recipes, replace: true }).pipe(Command.asNoop),
      ),
    ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)),
  },
  view: (h, model) => {
    const { orgId, recipeId, tab, revisionId } = h.props;
    const { shell } = h.reads.viewport;
    const read = h.queries.recipe;
    const recipe = newerOf(retainedQueryValue(read)?.recipe ?? null, model.saved);
    const up = { to: paths.recipes, label: "Recipes" };
    if (recipe === null) {
      const failed = AsyncResult.isFailure(read);
      if (failed && problemOf(read.cause).status === 404)
        return Gone(h, {
          what: "Recipe",
          name: model.saved?.name,
          back: { to: paths.recipes, label: "Go to recipes" },
        });
      return Page(h, {
        shell,
        up,
        title: undefined,
        children: [
          failed
            ? ProblemBanner(h, {
                error: read.cause,
                retry: { onPress: RecipeDetailMessage.ClickedRetry(), pending: read.waiting },
              })
            : PendingBlock(h, "Loading recipe"),
        ],
      });
    }
    const write = accessGate(h.queries.access, 0);
    const { latestRevision } = recipe;
    const { dirty } = model;
    const unsaved = "Save or discard your changes first.";
    const blocked = dirty
      ? unsaved
      : tab === "revisions" && revisionId !== null && revisionId !== latestRevision.id
        ? "Only the latest revision can be deployed."
        : null;
    const deploy = (look: "header" | "phone") =>
      DeployRecipe(h, {
        key: "deploy",
        props: { orgId, recipeId, name: recipe.name, look, blocked },
      });
    const menu = (round: boolean) =>
      Menu(h, {
        key: "more",
        props: {
          label: `Actions for ${recipe.name}`,
          round,
          ghost: !round,
          entries: [
            { value: "details", label: "Edit details", icon: "edit" },
            {
              value: "duplicate",
              label: "Duplicate",
              icon: "copy",
              ...(dirty ? { disabled: true, note: unsaved } : {}),
            },
            { value: "delete", label: "Delete", icon: "trash", danger: true, separated: true },
          ],
        },
        onEmit: { Picked: ({ value }) => RecipeDetailMessage.PickedAction({ action: value }) },
      });
    return Page(h, {
      shell,
      up,
      title: recipe.name,
      leading: [RecipeTile(h, recipe, revisionFacts(latestRevision)?.icon ?? null, "size-10")],
      meta: [
        h.span.class("text-xs").children(`Revision ${latestRevision.number}`),
        h.span
          .class("text-xs")
          .children(RelativeTime(h, { key: "time", props: { at: latestRevision.createdAt } })),
      ],
      phoneMeta: [
        h.span
          .attr("data-facts", "")
          .children(
            h.span.children(`Revision ${latestRevision.number}`),
            h.span.children(
              RelativeTime(h, { key: "time", props: { at: latestRevision.createdAt } }),
            ),
          ),
      ],
      actions: [deploy("header"), write.allowed ? menu(false) : null],
      phoneActions: [deploy("phone"), write.allowed ? menu(true) : null],
      nav: [
        SectionNav(h, {
          label: "Recipe sections",
          value: tab,
          keepsDraft: true,
          items: [
            { id: "recipe", label: "Recipe", to: paths.recipe(recipeId), unsaved: dirty },
            { id: "revisions", label: "Revisions", to: paths.recipe(recipeId, "revisions") },
          ],
        }),
      ],
      children: [
        DeployNotice(h, { key: "deploy-notice", props: { orgId, recipeId } }),
        h.queries.access._tag === "Initial"
          ? PendingBlock(h, "Loading recipe")
          : h.div
              .key("editor")
              .class(tab === "recipe" ? "flex min-w-0 flex-col phone:grow" : "hidden")
              .children(
                RecipeEditor(h, {
                  key: `editor:${model.reverts}`,
                  props: {
                    label: `YAML of ${recipe.name}`,
                    saved: latestRevision.yaml,
                    base: {
                      number: latestRevision.number,
                      revision: recipe.revision,
                      slugs: slugsOf(recipe),
                      name: recipe.name,
                    },
                    start: "",
                    seed: null,
                    readOnly: !write.allowed,
                    shown: tab === "recipe",
                    saving: model.saving,
                    problem: model.problem,
                    description: recipe.builtIn ? BUILT_IN : KEEPS,
                    copied: [],
                    note: null,
                  },
                  onEmit: {
                    Moved: ({ dirty: moved }) => RecipeDetailMessage.MovedDraft({ dirty: moved }),
                    Submitted: ({ yaml, name, revision }) =>
                      RecipeDetailMessage.Submitted({
                        recipe,
                        update: {
                          yaml,
                          revision: revision ?? recipe.revision,
                          ...(name === null ? {} : { name }),
                        },
                      }),
                  },
                }),
              ),
        tab === "revisions"
          ? RecipeRevisionsTab(h, {
              key: "revisions",
              props: { recipe, revisionId, mayWrite: write.allowed, dirty },
              onEmit: {
                Reverted: ({ recipe: saved }) => RecipeDetailMessage.Reverted({ recipe: saved }),
              },
            })
          : null,
        model.asking === "details"
          ? RecipeDetailsDialog(h, {
              key: "details",
              props: { recipe },
              onEmit: {
                Closed: () => RecipeDetailMessage.ClosedDialog(),
                Saved: ({ recipe: saved }) => RecipeDetailMessage.UpdatedRecipe({ recipe: saved }),
              },
            })
          : null,
        model.asking === "delete"
          ? DeleteRecipeDialog(h, {
              key: "delete",
              props: { recipeId, name: recipe.name },
              onEmit: {
                Deleted: () => RecipeDetailMessage.DeletedRecipe(),
                Closed: () => RecipeDetailMessage.ClosedDialog(),
              },
            })
          : null,
      ],
    });
  },
});

export const RecipeDetailScreen = RecipeDetailScreenNoDeps.pipe(
  Component.provide(projectsRecipesLayer),
);
