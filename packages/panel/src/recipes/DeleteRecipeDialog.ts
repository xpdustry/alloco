import { Ids } from "@alloco/contract";
import * as Schema from "effect/Schema";

import { DeleteRecipe } from "../projects/projectsRecipesApi.ts";
import { makeConfirmAction } from "../ui/makeConfirmAction.ts";

export const { definition: DeleteRecipeDialog } = makeConfirmAction({
  name: "DeleteRecipeDialog",
  target: Schema.Struct({ recipeId: Ids.RecipeId, name: Schema.String }),
  describe: ({ name }) => ({
    title: `Delete ${name}?`,
    description:
      "All of its revisions are deleted as well. You cannot delete a recipe while a server still uses it.",
    confirmLabel: "Delete recipe",
  }),
  run: ({ recipeId, name }) => DeleteRecipe.make({ recipeId, name }),
  done: ({ name }) => `${name} deleted`,
});
