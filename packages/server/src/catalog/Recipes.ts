import { Catalog, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import {
  Authorizer,
  type ReadFailure,
  type RunFailure,
  type RunOptions,
  type Seen,
} from "#access/Authorizer.ts";
import type { Forbidden } from "#access/Errors.ts";
import type { Viewer } from "#access/Policy.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import * as Crypto from "#crypto/Crypto.ts";
import { resourceChanged, resourceDeleted } from "#events/Drafts.ts";
import * as Parser from "#recipe-format/Parser.ts";
import type { CommitFailure } from "#store/Commit.ts";
import { NotFound, Conflict, Invalid } from "#store/Errors.ts";
import * as Rows from "#store/Rows.ts";

interface Shape {
  /**
   * Lists the recipes the caller sees: all of them for a node admin, else those an organisation
   * they see allows or runs. With `organisation`, only those its new servers may run.
   */
  readonly list: (
    principal: Principal,
    organisation?: Ids.OrgId,
  ) => Effect.Effect<Seen<ReadonlyArray<Catalog.Recipe>>, ReadFailure<NotFound | Forbidden>>;
  readonly get: (
    principal: Principal,
    recipe: Ids.RecipeId,
  ) => Effect.Effect<Seen<Catalog.Recipe>, ReadFailure<NotFound>>;
  /** Paginates revision metadata (without YAML), newest first. */
  readonly revisions: (
    principal: Principal,
    recipe: Ids.RecipeId,
    page: { readonly before?: Ids.RecipeRevisionId | undefined; readonly limit: number },
  ) => Effect.Effect<Seen<RevisionPage>, ReadFailure<NotFound>>;
  /** Reads one revision with its YAML; fails with `NotFound` if it belongs to another recipe. */
  readonly revision: (
    principal: Principal,
    recipe: Ids.RecipeId,
    revision: Ids.RecipeRevisionId,
  ) => Effect.Effect<Seen<Catalog.RecipeRevision>, ReadFailure<NotFound>>;
  /** Node admin only. */
  readonly create: (
    principal: Principal,
    input: Catalog.RecipeCreate,
    options?: RunOptions,
  ) => Effect.Effect<Catalog.Recipe, RunFailure<Conflict | NotFound | Invalid>>;
  /** Updates recipe metadata and appends a new immutable revision when YAML changes. */
  readonly update: (
    principal: Principal,
    recipe: Ids.RecipeId,
    input: Catalog.RecipeUpdate,
    options?: RunOptions,
  ) => Effect.Effect<Catalog.Recipe, RunFailure<Conflict | NotFound | Invalid>>;
  /** Soft-deletes a recipe; fails with `Conflict` while any live unit references it. */
  readonly delete: (
    principal: Principal,
    recipe: Ids.RecipeId,
    options?: RunOptions,
  ) => Effect.Effect<void, RunFailure<Conflict | NotFound>>;
  /**
   * Seeds built-in recipes at boot, skipping any slug that ever existed (including soft-deleted
   * ones) so admin edits and deletions persist. Returns newly inserted slugs.
   */
  readonly seed: (
    builtins: ReadonlyArray<Catalog.RecipeCreate>,
  ) => Effect.Effect<ReadonlyArray<string>, CommitFailure>;
}

interface RevisionPage {
  readonly revisions: ReadonlyArray<Catalog.RecipeRevisionSummary>;
  readonly nextBefore: Ids.RecipeRevisionId | null;
}

export class Recipes extends Context.Service<Recipes, Shape>()("alloco/catalog/Recipes") {}

const encodeShareGroups = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Array(Catalog.ShareGroup)),
);
const RecipeRow = Schema.Struct({
  id: Ids.RecipeId,
  slug: Schema.String,
  name: Schema.String,
  share_groups_json: Catalog.ShareGroup.pipe(Schema.Array, Schema.fromJsonString),
  revision: Schema.Int,
  created_at: Schema.Int,
  revision_id: Ids.RecipeRevisionId,
  number: Schema.Int,
  yaml: Schema.String,
  hash: Schema.String,
  revision_created_at: Schema.Int,
});

const hashOf = (yaml: string) => `sha256:${Crypto.sha256Hex(yaml)}`;

const SummaryRow = Schema.Struct({
  id: Ids.RecipeRevisionId,
  recipe_id: Ids.RecipeId,
  number: Schema.Int,
  hash: Schema.String,
  created_at: Schema.Int,
});
const RevisionRow = Schema.Struct({ ...SummaryRow.fields, yaml: Schema.String });

const summaryOf = (row: typeof SummaryRow.Type): Catalog.RecipeRevisionSummary => ({
  id: row.id,
  recipeId: row.recipe_id,
  number: row.number,
  hash: row.hash,
  createdAt: DateTime.makeUnsafe(row.created_at),
});

const revisionOf = (row: typeof RevisionRow.Type): Catalog.RecipeRevision => ({
  ...summaryOf(row),
  yaml: row.yaml,
});

const recipeOf = (row: typeof RecipeRow.Type): Catalog.Recipe => ({
  id: row.id,
  slug: row.slug,
  name: row.name,
  shareGroups: row.share_groups_json,
  latestRevision: revisionOf({
    id: row.revision_id,
    recipe_id: row.id,
    number: row.number,
    yaml: row.yaml,
    hash: row.hash,
    created_at: row.revision_created_at,
  }),
  revision: row.revision,
  createdAt: DateTime.makeUnsafe(row.created_at),
});

type Where = ReturnType<SqlClient.SqlClient["and"]>;

const allows = (sql: SqlClient.SqlClient) => sql`
  (o.allowed_recipe_ids_json IS NULL OR EXISTS (
    SELECT 1 FROM json_each(o.allowed_recipe_ids_json) allowed WHERE allowed.value = r.id
  ))
`;

/** Recipes an organisation in `organisations` allows, or runs on a live server. */
const seenBy = (sql: SqlClient.SqlClient, organisations: "all" | ReadonlySet<Ids.OrgId>) => {
  if (organisations === "all") return sql.and([]);
  const orgs = Arr.fromIterable(organisations);
  if (!Arr.isReadonlyArrayNonEmpty(orgs)) return sql.and([sql`1 = 0`]);
  return sql.and([
    sql`(
      EXISTS (
        SELECT 1 FROM organisations o
        WHERE o.deleted_at IS NULL AND ${sql.in("o.id", orgs)} AND ${allows(sql)}
      )
      OR EXISTS (
        SELECT 1 FROM units u JOIN projects p ON p.id = u.project_id
        WHERE u.recipe_id = r.id AND u.deleted_at IS NULL AND ${sql.in("p.organisation_id", orgs)}
      )
    )`,
  ]);
};

const runnableIn = (sql: SqlClient.SqlClient, org: Ids.OrgId) =>
  sql.and([sql`EXISTS (SELECT 1 FROM organisations o WHERE o.id = ${org} AND ${allows(sql)})`]);

const visibleTo = (viewer: Viewer) =>
  SqlClient.SqlClient.useSync((sql) => seenBy(sql, viewer.organisationsSeen));

const selectRecipes = (where: Where) =>
  SqlClient.SqlClient.use((sql) =>
    sql`
      SELECT r.id, r.slug, r.name, r.share_groups_json, r.revision, r.created_at,
        v.id AS revision_id, v.number, v.yaml, v.hash, v.created_at AS revision_created_at
      FROM recipes r
      JOIN recipe_revisions v ON v.recipe_id = r.id
        AND v.number = (SELECT max(number) FROM recipe_revisions WHERE recipe_id = r.id)
      WHERE r.deleted_at IS NULL AND ${where} ORDER BY r.slug
    `.pipe(Rows.all(RecipeRow), Effect.map(Arr.map(recipeOf))),
  );

const fetchRecipe = (id: Ids.RecipeId, where?: Where) =>
  SqlClient.SqlClient.use((sql) =>
    selectRecipes(sql.and([sql`r.id = ${id}`, ...(where === undefined ? [] : [where])])),
  ).pipe(Effect.flatMap(Rows.firstOr(() => NotFound.make({ resource: id }))));

const fetchRevisions = Effect.fn("Recipes.fetchRevisions")(function* (
  recipe: Ids.RecipeId,
  page: { readonly before?: Ids.RecipeRevisionId | undefined; readonly limit: number },
  visible: Where,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* fetchRecipe(recipe, visible);
  const before =
    page.before === undefined
      ? sql`1 = 1`
      : sql`number < (
          SELECT number FROM recipe_revisions WHERE id = ${page.before} AND recipe_id = ${recipe}
        )`;
  const rows = yield* sql`
    SELECT id, recipe_id, number, hash, created_at FROM recipe_revisions
    WHERE recipe_id = ${recipe} AND ${before} ORDER BY number DESC LIMIT ${page.limit + 1}
  `.pipe(Rows.all(SummaryRow));
  const revisions = Arr.map(Arr.take(rows, page.limit), summaryOf);
  const last = revisions.at(-1);
  return {
    revisions,
    nextBefore: rows.length > page.limit && last !== undefined ? last.id : null,
  } satisfies RevisionPage;
});

const fetchRevision = Effect.fn("Recipes.fetchRevision")(function* (
  recipe: Ids.RecipeId,
  revision: Ids.RecipeRevisionId,
  visible: Where,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* fetchRecipe(recipe, visible);
  return yield* sql`
    SELECT id, recipe_id, number, yaml, hash, created_at FROM recipe_revisions
    WHERE id = ${revision} AND recipe_id = ${recipe}
  `.pipe(
    Rows.all(RevisionRow),
    Effect.flatMap(Rows.firstOr(() => NotFound.make({ resource: revision }))),
    Effect.map(revisionOf),
  );
});

const shareGroupsJson = (groups: ReadonlyArray<Catalog.ShareGroup>) =>
  encodeShareGroups(groups).pipe(Effect.catchTags({ SchemaError: Effect.die }));

const refuseInvalid = (yaml: string) =>
  Effect.mapError(Effect.fromResult(Parser.parse(yaml)), (invalid) =>
    Invalid.make({ code: "invalid_recipe", detail: invalid.message }),
  );

const appendRevision = Effect.fn("Recipes.appendRevision")(function* (
  recipe: Ids.RecipeId,
  number: number,
  yaml: string,
  now: number,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* refuseInvalid(yaml);
  const id = yield* Ids.make("rcv");
  yield* sql`
    INSERT INTO recipe_revisions (id, recipe_id, number, yaml, hash, created_at)
    VALUES (${id}, ${recipe}, ${number}, ${yaml}, ${hashOf(yaml)}, ${now})
  `;
});

const refuseTakenSlug = Effect.fn("Recipes.refuseTakenSlug")(function* (slug: string) {
  const sql = yield* SqlClient.SqlClient;
  const taken = yield* sql`
    SELECT id FROM recipes WHERE slug = ${slug} AND deleted_at IS NULL
  `.pipe(Rows.ids);
  if (taken.length > 0) {
    return yield* Conflict.make({
      code: "slug_taken",
      detail: `A recipe named ${slug} already exists.`,
    });
  }
});

const applyUpdate = Effect.fn("Recipes.applyUpdate")(function* (
  current: Catalog.Recipe,
  input: Catalog.RecipeUpdate,
) {
  const sql = yield* SqlClient.SqlClient;
  if (input.revision !== current.revision) {
    return yield* Conflict.make({
      code: "stale_revision",
      detail: `The recipe changed (revision ${current.revision}, requested ${input.revision}). Reload and retry.`,
    });
  }
  const now = yield* Clock.currentTimeMillis;
  const latest = current.latestRevision;
  if (input.yaml !== undefined && hashOf(input.yaml) !== latest.hash) {
    yield* appendRevision(current.id, latest.number + 1, input.yaml, now);
  }
  yield* sql`
    UPDATE recipes SET name = ${input.name ?? current.name},
      share_groups_json = ${yield* shareGroupsJson(input.shareGroups ?? current.shareGroups)},
      revision = revision + 1, updated_at = ${now}
    WHERE id = ${current.id}
  `;
});

const insertRecipe = Effect.fn("Recipes.insertRecipe")(function* (input: Catalog.RecipeCreate) {
  const sql = yield* SqlClient.SqlClient;
  const id = yield* Ids.make("rcp");
  const now = yield* Clock.currentTimeMillis;
  yield* sql`
    INSERT INTO recipes (id, slug, name, share_groups_json, created_at, updated_at)
    VALUES (${id}, ${input.slug}, ${input.name},
      ${yield* shareGroupsJson(input.shareGroups ?? [])}, ${now}, ${now})
  `;
  yield* appendRevision(id, 1, input.yaml, now);
  return {
    id,
    event: resourceChanged({ scope: "node", resourceId: id, revision: 1, kind: "recipe", now }),
  };
});

/** Includes soft-deleted slugs so deleted built-ins are not re-seeded on reboot. */
const knownSlugs = SqlClient.SqlClient.use((sql) =>
  sql`SELECT DISTINCT slug AS id FROM recipes`.pipe(
    Rows.ids,
    Effect.map((rows) => new Set(Arr.map(rows, (row) => row.id))),
  ),
);

const make = Effect.gen(function* () {
  const authorizer = yield* Authorizer;

  const list: Shape["list"] = (principal, organisation) =>
    authorizer.read(
      principal,
      Effect.fn("Recipes.list")(function* (viewer) {
        const sql = yield* SqlClient.SqlClient;
        if (organisation !== undefined) {
          yield* viewer.require("org.read", { org: organisation });
          return yield* selectRecipes(runnableIn(sql, organisation));
        }
        return yield* selectRecipes(seenBy(sql, viewer.organisationsSeen));
      }),
    );

  const get: Shape["get"] = (principal, recipe) =>
    authorizer.read(principal, (viewer) =>
      Effect.flatMap(visibleTo(viewer), (visible) => fetchRecipe(recipe, visible)),
    );

  const revisions: Shape["revisions"] = (principal, recipe, page) =>
    authorizer.read(principal, (viewer) =>
      Effect.flatMap(visibleTo(viewer), (visible) => fetchRevisions(recipe, page, visible)),
    );

  const revision: Shape["revision"] = (principal, recipe, id) =>
    authorizer.read(principal, (viewer) =>
      Effect.flatMap(visibleTo(viewer), (visible) => fetchRevision(recipe, id, visible)),
    );

  const create: Shape["create"] = (principal, input, options) =>
    authorizer.run(
      principal,
      "recipe.write",
      {},
      input,
      Effect.fn("Recipes.create")(function* () {
        yield* refuseTakenSlug(input.slug);
        const { id, event } = yield* insertRecipe(input);
        return { result: yield* fetchRecipe(id), events: [event] };
      }),
      options,
    );

  const update: Shape["update"] = (principal, recipe, input, options) =>
    authorizer.run(
      principal,
      "recipe.write",
      {},
      { recipe, input },
      Effect.fn("Recipes.update")(function* () {
        const current = yield* fetchRecipe(recipe);
        yield* applyUpdate(current, input);
        const updated = yield* fetchRecipe(recipe);
        const now = yield* Clock.currentTimeMillis;
        return {
          result: updated,
          events: [
            resourceChanged({
              scope: "node",
              resourceId: recipe,
              revision: updated.revision,
              kind: "recipe",
              now,
            }),
          ],
        };
      }),
      options,
    );

  const remove: Shape["delete"] = (principal, recipe, options) =>
    authorizer.run(
      principal,
      "recipe.write",
      {},
      { recipe },
      Effect.fn("Recipes.delete")(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* fetchRecipe(recipe);
        const units = yield* sql`
          SELECT count(*) AS count FROM units WHERE recipe_id = ${recipe} AND deleted_at IS NULL
        `.pipe(Rows.count);
        if (units > 0) {
          return yield* Conflict.make({
            code: "recipe_in_use",
            detail:
              units === 1
                ? "1 unit still uses this recipe."
                : `${units} units still use this recipe.`,
          });
        }
        const now = yield* Clock.currentTimeMillis;
        yield* sql`UPDATE recipes SET deleted_at = ${now}, updated_at = ${now} WHERE id = ${recipe}`;
        return {
          result: undefined,
          events: [resourceDeleted({ scope: "node", resourceId: recipe, now })],
        };
      }),
      options,
    );

  const seed: Shape["seed"] = (builtins) =>
    authorizer.runSystem(
      "built-in recipes",
      "recipe.write",
      {},
      Effect.fn("Recipes.seed")(function* () {
        const known = yield* knownSlugs;
        const fresh = Arr.filter(builtins, (builtin) => !known.has(builtin.slug));
        // Built-in recipes are validated in tests; an invalid built-in is a build defect.
        const added = yield* Effect.forEach(
          fresh,
          (builtin) => insertRecipe(builtin).pipe(Effect.catchTags({ Invalid: Effect.die })),
          { concurrency: 1 },
        );
        return {
          result: Arr.map(fresh, (builtin) => builtin.slug),
          events: Arr.map(added, (each) => each.event),
        };
      }),
    );

  return Recipes.of({ list, get, revisions, revision, create, update, delete: remove, seed });
});

export const layer = Layer.effect(Recipes, make);
