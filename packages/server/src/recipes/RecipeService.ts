import { Catalog, Ids } from "@alloco/contract";
import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import { resourceChanged, resourceDeleted } from "@alloco/core/events/EventDrafts.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type { Forbidden } from "#access/AccessErrors.ts";
import type { Viewer } from "#access/AccessPolicy.ts";
import { Authorizer, type ReadFailure, type RunFailure, type Seen } from "#access/Authorizer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import type { CommitFailure } from "#store/Commit.ts";
import { type Query, ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { NotFound, Conflict, Invalid } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as Parser from "./format/Parser.ts";

interface Shape {
  /**
   * Lists the recipes the caller sees: all of them for a caller holding something on the node,
   * else those an organisation they see allows or runs. With `organisation`, only those its new servers may run.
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
  /** Needs `node: write` on the node. */
  readonly create: (
    principal: Principal,
    input: Catalog.RecipeCreate,
  ) => Effect.Effect<Catalog.Recipe, RunFailure<Conflict | NotFound | Invalid>>;
  /** Updates recipe metadata and appends a new immutable revision when YAML changes. */
  readonly update: (
    principal: Principal,
    recipe: Ids.RecipeId,
    input: Catalog.RecipeUpdate,
  ) => Effect.Effect<Catalog.Recipe, RunFailure<Conflict | NotFound | Invalid>>;
  /** Soft-deletes a recipe; fails with `Conflict` while any live unit references it. */
  readonly delete: (
    principal: Principal,
    recipe: Ids.RecipeId,
  ) => Effect.Effect<void, RunFailure<Conflict | NotFound>>;
  /**
   * Seeds built-in recipes at boot: a slug that never existed is inserted, and a built-in nobody
   * edited gains a revision when its shipped YAML changed. A deleted or edited recipe, or one
   * that only shares the slug, is left as it is; no server moves to the new revision.
   */
  readonly seed: (
    builtins: ReadonlyArray<Catalog.RecipeCreate>,
  ) => Effect.Effect<Seeded, CommitFailure>;
}

interface Seeded {
  readonly added: ReadonlyArray<string>;
  readonly updated: ReadonlyArray<string>;
}

interface RevisionPage {
  readonly revisions: ReadonlyArray<Catalog.RecipeRevisionSummary>;
  readonly nextBefore: Ids.RecipeRevisionId | null;
}

export class Recipes extends Context.Service<Recipes, Shape>()("alloco/recipes/Recipes") {}

const encodeShareGroups = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Array(Catalog.ShareGroup)),
);
const RecipeRow = Schema.Struct({
  id: Ids.RecipeId,
  slug: Schema.String,
  name: Schema.String,
  share_groups_json: Catalog.ShareGroup.pipe(Schema.Array, Schema.fromJsonString),
  builtin: Schema.Int,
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
  builtIn: row.builtin === 1,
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

type Where = ReturnType<Query["and"]>;

const allows = (sql: Query) => sql`
  (o.allowed_recipe_ids_json IS NULL OR EXISTS (
    SELECT 1 FROM json_each(o.allowed_recipe_ids_json) allowed WHERE allowed.value = r.id
  ))
`;

/** Recipes an organisation in `organisations` allows, or runs on a live server. */
const seenBy = (sql: Query, organisations: "all" | ReadonlySet<Ids.OrgId>) => {
  if (organisations === "all") return sql.and([]);
  const orgs = Arr.fromIterable(organisations);
  if (!Arr.isReadonlyArrayNonEmpty(orgs)) return sql.and([sql`1 = 0`]);
  return sql.and([
    sql`(
      EXISTS (
        SELECT 1 FROM organisation o
        WHERE o.deleted_at IS NULL AND ${sql.in("o.id", orgs)} AND ${allows(sql)}
      )
      OR EXISTS (
        SELECT 1 FROM unit u JOIN project p ON p.id = u.project_id
        WHERE u.recipe_id = r.id AND u.deleted_at IS NULL AND ${sql.in("p.organisation_id", orgs)}
      )
    )`,
  ]);
};

const runnableIn = (sql: Query, org: Ids.OrgId) =>
  sql.and([sql`EXISTS (SELECT 1 FROM organisation o WHERE o.id = ${org} AND ${allows(sql)})`]);

const visibleTo = (viewer: Viewer) =>
  ReadSql.useSync((sql) => seenBy(sql, viewer.organisationsSeen));

/** Whether `viewer` sees `recipe`, or saw it until it was deleted. */
export const reads = Effect.fn("Recipes.reads")(function* (viewer: Viewer, recipe: Ids.RecipeId) {
  const sql = yield* ReadSql;
  const count = yield* sql`
    SELECT count(*) AS count FROM recipe r
    WHERE r.id = ${recipe} AND ${seenBy(sql, viewer.organisationsSeen)}
  `.pipe(Rows.count);
  return count > 0;
});

const selectRecipes = (where: Where) =>
  ReadSql.use((sql) =>
    sql`
      SELECT r.id, r.slug, r.name, r.share_groups_json, r.builtin_hash IS NOT NULL AS builtin,
        r.revision, r.created_at, v.id AS revision_id, v.number, v.yaml, v.hash, v.created_at AS revision_created_at
      FROM recipe r
      JOIN recipe_revision v ON v.recipe_id = r.id
        AND v.number = (SELECT max(number) FROM recipe_revision WHERE recipe_id = r.id)
      WHERE r.deleted_at IS NULL AND ${where} ORDER BY r.slug
    `.pipe(Rows.all(RecipeRow), Effect.map(Arr.map(recipeOf))),
  );

export const iconsOf = Effect.fn("Recipes.iconsOf")(function* (
  viewer: Viewer,
  ids: ReadonlyArray<Ids.RecipeId>,
) {
  if (ids.length === 0) return new Map<Ids.RecipeId, string | null>();
  const sql = yield* ReadSql;
  const recipes = yield* selectRecipes(
    sql.and([sql.in("r.id", ids), seenBy(sql, viewer.organisationsSeen)]),
  );
  return new Map(
    recipes.map(({ id, latestRevision }) => [id, Catalog.recipeIcon(latestRevision.yaml)]),
  );
});

const fetchRecipe = (id: Ids.RecipeId, where?: Where) =>
  ReadSql.use((sql) =>
    selectRecipes(sql.and([sql`r.id = ${id}`, ...(where === undefined ? [] : [where])])),
  ).pipe(Effect.flatMap(Rows.firstOr(() => NotFound.make({ resource: id }))));

const fetchRevisions = Effect.fn("Recipes.fetchRevisions")(function* (
  recipe: Ids.RecipeId,
  page: { readonly before?: Ids.RecipeRevisionId | undefined; readonly limit: number },
  visible: Where,
) {
  const sql = yield* ReadSql;
  yield* fetchRecipe(recipe, visible);
  const before =
    page.before === undefined
      ? sql`1 = 1`
      : sql`number < (
          SELECT number FROM recipe_revision WHERE id = ${page.before} AND recipe_id = ${recipe}
        )`;
  const rows = yield* sql`
    SELECT id, recipe_id, number, coalesce(w.hash, v.hash) AS hash, created_at
    FROM recipe_revision v LEFT JOIN recipe_revision_rewrite w ON w.revision_id = v.id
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
  const sql = yield* ReadSql;
  yield* fetchRecipe(recipe, visible);
  return yield* sql`
    SELECT id, recipe_id, number, coalesce(w.yaml, v.yaml) AS yaml, coalesce(w.hash, v.hash) AS hash, created_at
    FROM recipe_revision v LEFT JOIN recipe_revision_rewrite w ON w.revision_id = v.id
    WHERE id = ${revision} AND recipe_id = ${recipe}
  `.pipe(
    Rows.all(RevisionRow),
    Effect.flatMap(Rows.firstOr(() => NotFound.make({ resource: revision }))),
    Effect.map(revisionOf),
  );
});

const shareGroupsJson = (groups: ReadonlyArray<Catalog.ShareGroup>) =>
  encodeShareGroups(groups).pipe(Effect.catchTags({ SchemaError: Effect.die }));

/** What saving `yaml` as a recipe would be refused for, each problem at its path. */
export const checked = (yaml: string): Catalog.RecipeChecked => ({
  problems: Parser.problemsOf(yaml),
});

const refuseInvalid = (yaml: string) =>
  Effect.mapError(Effect.fromResult(Parser.parseNew(yaml)), (invalid) =>
    Invalid.make({ code: "invalid_recipe", detail: invalid.message }),
  );

const appendRevision = Effect.fn("Recipes.appendRevision")(function* (
  recipe: Ids.RecipeId,
  number: number,
  yaml: string,
  now: number,
) {
  const sql = yield* WriteSql;
  yield* refuseInvalid(yaml);
  const id = yield* Ids.make("rcv");
  yield* sql`
    INSERT INTO recipe_revision (id, recipe_id, number, yaml, hash, created_at)
    VALUES (${id}, ${recipe}, ${number}, ${yaml}, ${hashOf(yaml)}, ${now})
  `;
});

const refuseTakenSlug = Effect.fn("Recipes.refuseTakenSlug")(function* (slug: string) {
  const sql = yield* ReadSql;
  const taken = yield* sql`
    SELECT id FROM recipe WHERE slug = ${slug} AND deleted_at IS NULL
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
  const sql = yield* WriteSql;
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
    UPDATE recipe SET name = ${input.name ?? current.name},
      share_groups_json = ${yield* shareGroupsJson(input.shareGroups ?? current.shareGroups)},
      revision = revision + 1, updated_at = ${now}
    WHERE id = ${current.id}
  `;
});

const insertRecipe = Effect.fn("Recipes.insertRecipe")(function* (
  input: Catalog.RecipeCreate,
  builtin: boolean,
) {
  const sql = yield* WriteSql;
  const id = yield* Ids.make("rcp");
  const now = yield* Clock.currentTimeMillis;
  yield* sql`
    INSERT INTO recipe (id, slug, name, share_groups_json, builtin_hash, created_at, updated_at)
    VALUES (${id}, ${input.slug}, ${input.name},
      ${yield* shareGroupsJson(input.shareGroups ?? [])},
      ${builtin ? hashOf(input.yaml) : null}, ${now}, ${now})
  `;
  yield* appendRevision(id, 1, input.yaml, now);
  return {
    id,
    event: resourceChanged({ scope: "node", resourceId: id, revision: 1, kind: "recipe", now }),
  };
});

const BuiltinRow = Schema.Struct({
  id: Ids.RecipeId,
  slug: Schema.String,
  name: Schema.String,
  builtin_hash: Schema.String,
  revision: Schema.Int,
  number: Schema.Int,
  hash: Schema.String,
  yaml: Schema.String,
});

/** Live built-ins whose latest revision is still the shipped YAML they were seeded with. */
const unedited = ReadSql.use((sql) =>
  sql`
    SELECT r.id, r.slug, r.name, r.builtin_hash, r.revision, v.number, v.hash, v.yaml FROM recipe r
    JOIN recipe_revision v ON v.recipe_id = r.id
      AND v.number = (SELECT max(number) FROM recipe_revision WHERE recipe_id = r.id)
    WHERE r.deleted_at IS NULL AND r.builtin_hash IS NOT NULL AND v.hash = r.builtin_hash
  `.pipe(Rows.all(BuiltinRow)),
);

/** The name the recipe's shipped YAML gave it, which the recipe keeps until someone renames it. */
const shippedName = (yaml: string) =>
  Result.match(Parser.parse(yaml), {
    onFailure: () => undefined,
    onSuccess: ({ recipe }) => recipe.name,
  });

/**
 * Appends `builtin`'s shipped YAML as the recipe's next revision, and takes its name unless someone
 * renamed the recipe; servers stay where they are.
 */
const updateBuiltin = Effect.fn("Recipes.updateBuiltin")(function* (
  row: typeof BuiltinRow.Type,
  builtin: Catalog.RecipeCreate,
) {
  const sql = yield* WriteSql;
  const now = yield* Clock.currentTimeMillis;
  yield* appendRevision(row.id, row.number + 1, builtin.yaml, now);
  const name = row.name === shippedName(row.yaml) ? builtin.name : row.name;
  yield* sql`
    UPDATE recipe SET name = ${name}, builtin_hash = ${hashOf(builtin.yaml)},
      revision = revision + 1, updated_at = ${now}
    WHERE id = ${row.id}
  `;
  return resourceChanged({
    scope: "node",
    resourceId: row.id,
    revision: row.revision + 1,
    kind: "recipe",
    now,
  });
});

/** Includes soft-deleted slugs so deleted built-ins are not re-seeded on reboot. */
const knownSlugs = ReadSql.use((sql) =>
  sql`SELECT DISTINCT slug AS id FROM recipe`.pipe(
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
        const sql = yield* ReadSql;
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

  const create: Shape["create"] = (principal, input) =>
    authorizer.run(
      principal,
      "recipe.write",
      {},
      Effect.fn("Recipes.create")(function* () {
        yield* refuseTakenSlug(input.slug);
        const { id, event } = yield* insertRecipe(input, false);
        return { result: yield* fetchRecipe(id), events: [event] };
      }),
    );

  const update: Shape["update"] = (principal, recipe, input) =>
    authorizer.run(
      principal,
      "recipe.write",
      {},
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
    );

  const remove: Shape["delete"] = (principal, recipe) =>
    authorizer.run(
      principal,
      "recipe.write",
      {},
      Effect.fn("Recipes.delete")(function* () {
        const sql = yield* WriteSql;
        yield* fetchRecipe(recipe);
        const units = yield* sql`
          SELECT count(*) AS count FROM unit WHERE recipe_id = ${recipe} AND deleted_at IS NULL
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
        yield* sql`UPDATE recipe SET deleted_at = ${now}, updated_at = ${now} WHERE id = ${recipe}`;
        return {
          result: undefined,
          events: [resourceDeleted({ scope: "node", resourceId: recipe, now })],
        };
      }),
    );

  const seed: Shape["seed"] = (builtins) =>
    authorizer.runSystem(
      "built-in recipes",
      "recipe.write",
      {},
      Effect.fn("Recipes.seed")(function* () {
        const known = yield* knownSlugs;
        const fresh = Arr.filter(builtins, (builtin) => !known.has(builtin.slug));
        const kept = yield* unedited;
        const stale = Arr.filterMap(builtins, (builtin) => {
          const row = kept.find((each) => each.slug === builtin.slug);
          return row === undefined || row.builtin_hash === hashOf(builtin.yaml)
            ? Result.failVoid
            : Result.succeed([row, builtin] as const);
        });
        // Built-in recipes are validated in tests; an invalid built-in is a build defect.
        const added = yield* Effect.forEach(
          fresh,
          (builtin) => insertRecipe(builtin, true).pipe(Effect.catchTags({ Invalid: Effect.die })),
          { concurrency: 1 },
        );
        const updated = yield* Effect.forEach(
          stale,
          ([row, builtin]) =>
            updateBuiltin(row, builtin).pipe(Effect.catchTags({ Invalid: Effect.die })),
          { concurrency: 1 },
        );
        const seeded: Seeded = {
          added: Arr.map(fresh, (builtin) => builtin.slug),
          updated: Arr.map(stale, ([row]) => row.slug),
        };
        return { result: seeded, events: [...Arr.map(added, (each) => each.event), ...updated] };
      }),
    );

  return Recipes.of({ list, get, revisions, revision, create, update, delete: remove, seed });
});

export const layer = Layer.effect(Recipes, make);
