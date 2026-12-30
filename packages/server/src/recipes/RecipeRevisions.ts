import { type Catalog, Ids } from "@alloco/contract";
import { type Phase, type Recipe, stepsOf, variableOf } from "@alloco/contract/recipe-format";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type { Entry } from "#catalog/Environment.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";

import * as Parser from "./format/Parser.ts";
import { readinessOfRecipe } from "./format/RecipeReadiness.ts";

const YamlRow = Schema.Struct({ id: Ids.RecipeRevisionId, yaml: Schema.String });

const selectYaml = (revisions: ReadonlyArray<Ids.RecipeRevisionId>) =>
  ReadSql.use((sql) =>
    sql`
      SELECT v.id, coalesce(w.yaml, v.yaml) AS yaml FROM recipe_revision v
      LEFT JOIN recipe_revision_rewrite w ON w.revision_id = v.id WHERE ${sql.in("v.id", revisions)}
    `.pipe(Rows.all(YamlRow)),
  );

export const recipeAt = Effect.fn("RecipeRevisions.recipeAt")(function* (
  revision: Ids.RecipeRevisionId,
) {
  const { yaml } = yield* selectYaml([revision]).pipe(
    Effect.flatMap(
      Rows.firstOr(() => {
        const message = `recipe revision ${revision} does not exist`;
        return Parser.RecipeInvalid.make({ issues: [{ path: [], message }] });
      }),
    ),
  );
  return yield* Effect.fromResult(Parser.parse(yaml));
});

/** The recipes at `revisions` that still parse. */
export const recipesAt = Effect.fn("RecipeRevisions.recipesAt")(function* (
  revisions: Iterable<Ids.RecipeRevisionId>,
) {
  const wanted = Arr.dedupe(revisions);
  const rows = wanted.length === 0 ? [] : yield* selectYaml(wanted);
  return new Map(
    rows.flatMap(({ id, yaml }) =>
      Result.match(Parser.parse(yaml), {
        onFailure: () => [],
        onSuccess: (recipe) => [[id, recipe] as const],
      }),
    ),
  );
});

/** The recipe at `revision`, if it still parses. */
const readableAt = (revision: Ids.RecipeRevisionId) => Effect.option(recipeAt(revision));

const PinnedRow = Schema.Struct({ recipe_revision_id: Ids.RecipeRevisionId });

/** The recipe `unit`'s next start runs, if it has one that still parses. */
export const desiredRecipe = Effect.fn("RecipeRevisions.desiredRecipe")(function* (
  unit: Ids.UnitId,
) {
  const sql = yield* ReadSql;
  const pinned = yield* sql`
    SELECT s.recipe_revision_id FROM unit u JOIN effective_spec s ON s.id = u.desired_spec_id
    WHERE u.id = ${unit} AND s.recipe_revision_id IS NOT NULL
  `.pipe(Rows.oneOption(PinnedRow));
  return Option.isNone(pinned) ? Option.none() : yield* readableAt(pinned.value.recipe_revision_id);
});

export const recipeOfSpec = Effect.fn("RecipeRevisions.recipeOfSpec")(function* (spec: Ids.SpecId) {
  const sql = yield* ReadSql;
  const pinned = yield* sql`
    SELECT recipe_revision_id FROM effective_spec
    WHERE id = ${spec} AND recipe_revision_id IS NOT NULL
  `.pipe(Rows.oneOption(PinnedRow));
  return Option.isNone(pinned)
    ? Option.none()
    : yield* Effect.asSome(recipeAt(pinned.value.recipe_revision_id));
});

/**
 * The variables `recipe` means to be left unset: neither required nor given a default or a
 * generated value. One that has a value by design stops the start when unset, as an undeclared
 * name does.
 */
export const optionalVariables = (recipe: Pick<Recipe, "variables">): ReadonlySet<string> =>
  new Set(
    Object.entries(recipe.variables).flatMap(([name, variable]) =>
      !variable.required && variable.default === undefined && variable.generate === undefined
        ? [name]
        : [],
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

/** What the runs of a spec that names no readiness are checked by, given its recipe. */
export const checkedByRecipe = (recipe: Recipe | undefined): Catalog.UnitReadiness =>
  recipe === undefined ? RUNNING : (readinessOfRecipe(recipe).readiness ?? RUNNING);

/**
 * What a spec's runs are checked by. One saved before recipes named a readiness carries none, and
 * stays as saved so that it asks no restart: the recipe revision it pins says it, if it parses.
 */
export const checkedBy = (spec: {
  readonly readiness: Catalog.UnitReadiness | null | undefined;
  readonly recipeRevisionId: Ids.RecipeRevisionId | null;
}) => {
  if (spec.readiness !== null && spec.readiness !== undefined)
    return Effect.succeed(spec.readiness);
  if (spec.recipeRevisionId === null) return Effect.succeed(RUNNING);
  return Effect.map(readableAt(spec.recipeRevisionId), (recipe) =>
    checkedByRecipe(Option.getOrUndefined(recipe)),
  );
};

const InstallerRow = Schema.Struct({ ...PinnedRow.fields, target: Schema.String });

const PHASES: ReadonlyArray<Phase> = ["install", "update", "reinstall"];

/**
 * Whether `volume` holds a recipe installer's scratch: a live unit mounts it where its desired or
 * applied recipe puts its first volume (`recipes/StepCompiler.ts`), and that recipe has a step to run
 * there. A recipe that no longer parses counts as none, so the volume is backed up whole.
 */
export const holdsInstallerScratch = Effect.fn("RecipeRevisions.holdsInstallerScratch")(function* (
  volume: Ids.VolumeId,
) {
  const sql = yield* ReadSql;
  const rows = yield* sql`
    SELECT DISTINCT m.target, s.recipe_revision_id FROM mount m
    JOIN unit u ON u.id = m.unit_id AND u.deleted_at IS NULL
    JOIN effective_spec s ON s.id IN (u.desired_spec_id, u.applied_spec_id)
    WHERE m.volume_id = ${volume} AND s.recipe_revision_id IS NOT NULL
  `.pipe(Rows.all(InstallerRow));
  for (const { target, recipe_revision_id } of rows) {
    const read = yield* readableAt(recipe_revision_id);
    const recipe = Option.getOrUndefined(read);
    const isFirst = recipe?.volumes[0]?.target === target;
    if (isFirst && PHASES.some((phase) => stepsOf(recipe, phase).length > 0)) return true;
  }
  return false;
});
