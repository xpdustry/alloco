import { Ids } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import { RecipeInvalid } from "#recipe-format/Errors.ts";
import * as Parser from "#recipe-format/Parser.ts";
import { stepsOf, type Phase, type Recipe } from "#recipe-format/Schema.ts";
import * as Rows from "#store/Rows.ts";

const YamlRow = Schema.Struct({ yaml: Schema.String });
const RevisionRow = Schema.Struct({ recipe_revision_id: Schema.NullOr(Ids.RecipeRevisionId) });

export const recipeAt = Effect.fn("RecipeRevisions.recipeAt")(function* (
  revision: Ids.RecipeRevisionId,
) {
  const sql = yield* SqlClient.SqlClient;
  const row = yield* sql`SELECT yaml FROM recipe_revisions WHERE id = ${revision}`.pipe(
    Rows.oneOr(YamlRow, () =>
      RecipeInvalid.make({ issues: [`recipe revision ${revision} does not exist`] }),
    ),
  );
  return yield* Effect.fromResult(Parser.parse(row.yaml)).pipe(
    Effect.map((parsed) => parsed.recipe),
  );
});

const revisionOfSpec = (spec: Ids.SpecId) =>
  SqlClient.SqlClient.use((sql) =>
    sql`SELECT recipe_revision_id FROM effective_specs WHERE id = ${spec}`.pipe(
      Rows.oneOption(RevisionRow),
      Effect.map(Option.flatMap((row) => Option.fromNullishOr(row.recipe_revision_id))),
    ),
  );

export const recipeOfSpec = (spec: Ids.SpecId) =>
  Effect.flatMap(revisionOfSpec(spec), (revision) =>
    Option.isNone(revision)
      ? Effect.succeedNone
      : recipeAt(revision.value).pipe(
          Effect.asSome,
          Effect.catchTags({ RecipeInvalid: () => Effect.succeedNone }),
        ),
  );

const InstallerRow = Schema.Struct({
  target: Schema.String,
  recipe_revision_id: Ids.RecipeRevisionId,
});

const PHASES: ReadonlyArray<Phase> = ["install", "update", "reinstall"];

const installs = (recipe: Recipe) => PHASES.some((phase) => stepsOf(recipe, phase).length > 0);

/**
 * Whether `volume` holds a recipe installer's scratch: a live unit mounts it where its desired or
 * applied recipe puts its first volume (`recipe-core/Steps.ts`), and that recipe has a step to run
 * there. A recipe that no longer parses counts as none, so the volume is backed up whole.
 */
export const holdsInstallerScratch = Effect.fn("RecipeRevisions.holdsInstallerScratch")(function* (
  volume: Ids.VolumeId,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    SELECT DISTINCT m.target, s.recipe_revision_id FROM mounts m
    JOIN units u ON u.id = m.unit_id AND u.deleted_at IS NULL
    JOIN effective_specs s ON s.id IN (u.desired_spec_id, u.applied_spec_id)
    WHERE m.volume_id = ${volume} AND s.recipe_revision_id IS NOT NULL
  `.pipe(Rows.all(InstallerRow));
  const installer = yield* Effect.findFirst(rows, (row) =>
    recipeAt(row.recipe_revision_id).pipe(
      Effect.map((recipe) => installs(recipe) && recipe.volumes[0]?.target === row.target),
      Effect.catchTags({ RecipeInvalid: () => Effect.succeed(false) }),
    ),
  );
  return Option.isSome(installer);
});
