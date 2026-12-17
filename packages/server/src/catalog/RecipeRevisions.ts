import type { Catalog, Ids } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import { RecipeInvalid } from "#recipe-format/Errors.ts";
import * as Parser from "#recipe-format/Parser.ts";
import { readinessOfRecipe } from "#recipe-format/Readiness.ts";
import * as Rows from "#store/Rows.ts";

const YamlRow = Schema.Struct({ yaml: Schema.String });

export const recipeAt = Effect.fn("RecipeRevisions.recipeAt")(function* (
  revision: Ids.RecipeRevisionId,
) {
  const sql = yield* SqlClient.SqlClient;
  const row = yield* sql`SELECT coalesce(w.yaml, v.yaml) AS yaml FROM recipe_revision v
    LEFT JOIN recipe_revision_rewrite w ON w.revision_id = v.id WHERE v.id = ${revision}`.pipe(
    Rows.oneOr(YamlRow, () =>
      RecipeInvalid.make({ issues: [`recipe revision ${revision} does not exist`] }),
    ),
  );
  return yield* Effect.fromResult(Parser.parse(row.yaml)).pipe(
    Effect.map((parsed) => parsed.recipe),
  );
});

const RUNNING: Catalog.UnitReadiness = { type: "running" };

/**
 * What a spec's runs are checked by. A recipe unit's spec saved before recipes named a readiness
 * carries none, and stays as saved so that it asks no restart: the recipe revision it pins says
 * what its runs are checked by. A recipe that no longer parses names nothing.
 */
export const checkedBy = (spec: {
  readonly readiness: Catalog.UnitReadiness | null | undefined;
  readonly recipeRevisionId: Ids.RecipeRevisionId | null;
}) => {
  if (spec.readiness !== null && spec.readiness !== undefined) {
    return Effect.succeed(spec.readiness);
  }
  if (spec.recipeRevisionId === null) return Effect.succeed(RUNNING);
  return recipeAt(spec.recipeRevisionId).pipe(
    Effect.map((recipe) => readinessOfRecipe(recipe).readiness ?? RUNNING),
    Effect.catchTags({ RecipeInvalid: () => Effect.succeed(RUNNING) }),
  );
};
