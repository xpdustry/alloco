import { Ids } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { DeleteRecipe } from "../projects/projectsRecipesApi.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.ts";
import { notice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";

const DeleteRecipeMessage = UiSchema.TaggedEnum({
  Confirmed: {},
  Succeeded: {},
  Failed: { problem: Problem },
  Closed: {},
});

const DeleteRecipeEvents = UiSchema.TaggedEnum({ Deleted: {}, Closed: {} });

export const DeleteRecipeDialog = Html.component({
  name: "DeleteRecipeDialog",
  props: Schema.Struct({ recipeId: Ids.RecipeId, name: Schema.String }),
  model: Schema.Struct({ pending: Schema.Boolean, problem: Schema.NullOr(Problem) }),
  message: DeleteRecipeMessage,
  events: DeleteRecipeEvents,
}).make({
  init: () => ({ pending: false, problem: null }),
  update: {
    Confirmed: ($) =>
      $.model.pending
        ? $.model
        : $.set({ pending: true, problem: null }).run(
            DeleteRecipe.make({ recipeId: $.props.recipeId, name: $.props.name }).pipe(
              Command.match({
                onSuccess: () => DeleteRecipeMessage.Succeeded(),
                onFailure: (error) => DeleteRecipeMessage.Failed({ problem: problemOf(error) }),
              }),
            ),
          ),
    Succeeded: ($) =>
      $.evolve({ pending: false })
        .send(ToastProvider, notice("success", `${$.props.name} deleted`))
        .emit(DeleteRecipeEvents.Deleted()),
    Failed: ($, { problem }) => $.set({ pending: false, problem }),
    Closed: ($) => $.emit(DeleteRecipeEvents.Closed()),
  },
  view: (h, model) =>
    ConfirmDialog(h, {
      key: "delete",
      props: {
        open: true,
        title: `Delete ${h.props.name}?`,
        description:
          "All of its revisions are deleted as well. You cannot delete a recipe while a server still uses it.",
        confirmLabel: "Delete recipe",
        pending: model.pending,
        problem: model.problem,
      },
      onEmit: {
        Confirmed: () => DeleteRecipeMessage.Confirmed(),
        Closed: () => DeleteRecipeMessage.Closed(),
      },
    }),
});
