import { type Catalog, Ids } from "@alloco/contract";
import { type Recipe, variableOf } from "@alloco/contract/recipe-format";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import { RecipeInvalid } from "#recipe-format/Errors.ts";
import * as Parser from "#recipe-format/Parser.ts";
import { readinessOfRecipe } from "#recipe-format/Readiness.ts";
import * as Rows from "#store/Rows.ts";

import type { Entry } from "./Environment.ts";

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

const DesiredRow = Schema.Struct({ recipe_revision_id: Ids.RecipeRevisionId });

/** The recipe `unit`'s next start runs, if it has one that still parses. */
export const desiredRecipe = (unit: Ids.UnitId) =>
  SqlClient.SqlClient.use((sql) =>
    sql`
      SELECT s.recipe_revision_id FROM unit u JOIN effective_spec s ON s.id = u.desired_spec_id
      WHERE u.id = ${unit} AND s.recipe_revision_id IS NOT NULL
    `.pipe(Rows.oneOption(DesiredRow)),
  ).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeedNone,
        onSome: (row) =>
          recipeAt(row.recipe_revision_id).pipe(
            Effect.asSome,
            Effect.catchTags({ RecipeInvalid: () => Effect.succeedNone }),
          ),
      }),
    ),
  );

/**
 * The variables `recipe` means to be left unset: neither required nor given a default or a
 * generated value. One that has a value by design stops the start when unset, as an undeclared
 * name does.
 */
export const optionalVariables = (recipe: Pick<Recipe, "variables">): ReadonlySet<string> =>
  new Set(
    Arr.filterMap(Object.entries(recipe.variables), ([name, variable]) =>
      !variable.required && variable.default === undefined && variable.generate === undefined
        ? Result.succeed(name)
        : Result.failVoid,
    ),
  );

/**
 * The first of `variables` that holds in plain text what `recipe` declares a secret: older units
 * could inherit a plain project value for one.
 */
export const unsealedSecret = (
  recipe: Pick<Recipe, "variables">,
  variables: ReadonlyArray<Entry>,
) =>
  Arr.findFirst(
    variables,
    ({ key, value }) => value.kind === "value" && variableOf(recipe, key)?.secret === true,
  );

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
