import { Catalog, Ids } from "@alloco/contract";
import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import { resourceChanged, resourceDeleted } from "@alloco/core/events/EventDrafts.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { Authorizer, type Viewer } from "#access/Authorizer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import { type Query, ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { NotFound, Conflict, Invalid } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as Parser from "./format/Parser.ts";

const createdAt = Schema.DateTimeUtcFromMillis;
const SummaryRow = Schema.Struct({ ...Catalog.RecipeRevisionSummary.fields, createdAt });
const RevisionRow = Schema.Struct({ ...Catalog.RecipeRevision.fields, createdAt });
const RecipeRow = Schema.Struct({
  ...Catalog.Recipe.fields,
  shareGroups: Schema.fromJsonString(Catalog.Recipe.fields.shareGroups),
  builtIn: Schema.BooleanFromBit,
  latestRevision: Schema.fromJsonString(RevisionRow),
  createdAt,
  /** The hash of the shipped YAML it was last brought up to. */
  builtinHash: Schema.NullOr(Schema.String),
});
type Row = typeof RecipeRow.Type;

const encodeShareGroups = Schema.encodeEffect(
  Schema.fromJsonString(Catalog.Recipe.fields.shareGroups),
);

const hashOf = (yaml: string) => `sha256:${Crypto.sha256Hex(yaml)}`;

type Where = ReturnType<Query["and"]>;

const allows = (sql: Query) => sql`
  (o.allowed_recipe_ids_json IS NULL OR EXISTS (
    SELECT 1 FROM json_each(o.allowed_recipe_ids_json) allowed WHERE allowed.value = r.id
  ))
`;

/** Recipes an organisation the viewer sees allows, or runs on a live server. */
const seenBy = (sql: Query, { organisationsSeen }: Viewer) => {
  if (organisationsSeen === "all") return sql.and([]);
  const orgs = Arr.fromIterable(organisationsSeen);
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

/** Whether `viewer` sees `recipe`, or saw it until it was deleted. */
export const reads = Effect.fn("Recipes.reads")(function* (viewer: Viewer, recipe: Ids.RecipeId) {
  const sql = yield* ReadSql;
  const count = yield* sql`
    SELECT count(*) AS count FROM recipe r WHERE r.id = ${recipe} AND ${seenBy(sql, viewer)}
  `.pipe(Rows.count);
  return count > 0;
});

const selectRecipes = (where: (sql: Query) => Where) =>
  ReadSql.use((sql) =>
    sql`
      SELECT r.id, r.slug, r.name, r.share_groups_json AS "shareGroups", r.revision,
        r.builtin_hash IS NOT NULL AS "builtIn", r.builtin_hash AS "builtinHash",
        r.created_at AS "createdAt",
        json_object('id', v.id, 'recipeId', r.id, 'number', v.number, 'yaml', v.yaml,
          'hash', v.hash, 'createdAt', v.created_at) AS "latestRevision"
      FROM recipe r
      JOIN recipe_revision v ON v.recipe_id = r.id
        AND v.number = (SELECT max(number) FROM recipe_revision WHERE recipe_id = r.id)
      WHERE r.deleted_at IS NULL AND ${where(sql)} ORDER BY r.slug
    `.pipe(Rows.all(RecipeRow)),
  );

export const iconsOf = Effect.fn("Recipes.iconsOf")(function* (
  viewer: Viewer,
  ids: ReadonlyArray<Ids.RecipeId>,
) {
  if (ids.length === 0) return new Map<Ids.RecipeId, string | null>();
  const recipes = yield* selectRecipes((sql) =>
    sql.and([sql.in("r.id", ids), seenBy(sql, viewer)]),
  );
  return new Map(
    recipes.map(({ id, latestRevision }) => [id, Catalog.recipeIcon(latestRevision.yaml)]),
  );
});

const fetchRecipe = (id: Ids.RecipeId, viewer?: Viewer) =>
  selectRecipes((sql) =>
    sql.and([sql`r.id = ${id}`, ...(viewer === undefined ? [] : [seenBy(sql, viewer)])]),
  ).pipe(Effect.flatMap(Rows.firstOr(() => NotFound.make({ resource: id }))));

/** What saving `yaml` as a recipe would be refused for, each problem at its path. */
export const checked = (yaml: string): Catalog.RecipeChecked => ({
  problems: Result.match(Parser.parseNew(yaml), {
    onFailure: ({ issues }) => issues,
    onSuccess: () => [],
  }),
});

const appendRevision = Effect.fn("Recipes.appendRevision")(function* (
  recipe: Ids.RecipeId,
  number: number,
  yaml: string,
) {
  const sql = yield* WriteSql;
  yield* Effect.mapError(Effect.fromResult(Parser.parseNew(yaml)), ({ message }) =>
    Invalid.make({ code: "invalid_recipe", detail: message }),
  );
  yield* sql`
    INSERT INTO recipe_revision (id, recipe_id, number, yaml, hash, created_at)
    VALUES (${yield* Ids.make("rcv")}, ${recipe}, ${number}, ${yaml}, ${hashOf(yaml)},
      ${yield* Clock.currentTimeMillis})
  `;
});

const changed = (resourceId: Ids.RecipeId, revision: number) =>
  Effect.map(Clock.currentTimeMillis, (now) =>
    resourceChanged({ scope: "node", resourceId, revision, kind: "recipe", now }),
  );

const insert = Effect.fn("Recipes.insert")(function* (
  { slug, name, shareGroups = [], yaml }: Catalog.RecipeCreate,
  builtIn: boolean,
) {
  const sql = yield* WriteSql;
  const id = yield* Ids.make("rcp");
  const now = yield* Clock.currentTimeMillis;
  const groups = yield* Effect.orDie(encodeShareGroups(shareGroups));
  yield* sql`
    INSERT INTO recipe (id, slug, name, share_groups_json, builtin_hash, created_at, updated_at)
    VALUES (${id}, ${slug}, ${name}, ${groups}, ${builtIn ? hashOf(yaml) : null}, ${now}, ${now})
  `;
  yield* appendRevision(id, 1, yaml);
  return { id, event: yield* changed(id, 1) };
});

/** Saves `next` over `current`, its YAML as a new revision where it differs from the latest. */
const revise = Effect.fn("Recipes.revise")(function* (
  { id, latestRevision: latest, revision }: Row,
  next: Pick<Row, "name" | "shareGroups" | "builtinHash"> & { readonly yaml: string },
) {
  const sql = yield* WriteSql;
  if (hashOf(next.yaml) !== latest.hash) yield* appendRevision(id, latest.number + 1, next.yaml);
  yield* sql`
    UPDATE recipe SET name = ${next.name}, builtin_hash = ${next.builtinHash},
      share_groups_json = ${yield* Effect.orDie(encodeShareGroups(next.shareGroups))},
      revision = revision + 1, updated_at = ${yield* Clock.currentTimeMillis}
    WHERE id = ${id}
  `;
  return yield* changed(id, revision + 1);
});

/** Whether someone gave `recipe` another name than its shipped YAML did. */
const isRenamed = ({ name, latestRevision }: Row) =>
  Result.match(Parser.parse(latestRevision.yaml), {
    onFailure: () => true,
    onSuccess: (recipe) => recipe.name !== name,
  });

export const Recipes = Effect.gen(function* () {
  const authorizer = yield* Authorizer;

  /**
   * The recipes the caller sees: all of them for a caller holding something on the node, else those
   * an organisation they see allows or runs. With `organisation`, only those its new servers may run.
   */
  const list = (principal: Principal, organisation?: Ids.OrgId) =>
    authorizer.read(principal, (viewer) =>
      Effect.gen(function* () {
        if (organisation !== undefined) yield* viewer.require("org.read", { org: organisation });
        const recipes: ReadonlyArray<Catalog.Recipe> = yield* selectRecipes((sql) =>
          organisation === undefined
            ? seenBy(sql, viewer)
            : sql.and([
                sql`EXISTS (
                  SELECT 1 FROM organisation o WHERE o.id = ${organisation} AND ${allows(sql)}
                )`,
              ]),
        );
        return recipes;
      }),
    );

  const get = (principal: Principal, recipe: Ids.RecipeId) =>
    authorizer.read(principal, (viewer) =>
      Effect.map(fetchRecipe(recipe, viewer), (found): Catalog.Recipe => found),
    );

  /** A page of revisions without their YAML, newest first. */
  const revisions = (
    principal: Principal,
    recipe: Ids.RecipeId,
    page: { readonly before?: Ids.RecipeRevisionId | undefined; readonly limit: number },
  ) =>
    authorizer.read(principal, (viewer) =>
      Effect.gen(function* () {
        const sql = yield* ReadSql;
        yield* fetchRecipe(recipe, viewer);
        const before =
          page.before === undefined
            ? sql`1 = 1`
            : sql`v.number < (
                SELECT number FROM recipe_revision WHERE id = ${page.before} AND recipe_id = ${recipe}
              )`;
        const rows = yield* sql`
          SELECT v.id, v.recipe_id AS "recipeId", v.number, coalesce(w.hash, v.hash) AS hash,
            v.created_at AS "createdAt"
          FROM recipe_revision v LEFT JOIN recipe_revision_rewrite w ON w.revision_id = v.id
          WHERE v.recipe_id = ${recipe} AND ${before}
          ORDER BY v.number DESC LIMIT ${page.limit + 1}
        `.pipe(Rows.all(SummaryRow));
        const shown = Arr.take(rows, page.limit);
        const last = shown.at(-1);
        return {
          revisions: shown,
          nextBefore: rows.length > page.limit && last !== undefined ? last.id : null,
        };
      }),
    );

  const revision = (principal: Principal, recipe: Ids.RecipeId, id: Ids.RecipeRevisionId) =>
    authorizer.read(principal, (viewer) =>
      Effect.gen(function* () {
        const sql = yield* ReadSql;
        yield* fetchRecipe(recipe, viewer);
        return yield* sql`
          SELECT v.id, v.recipe_id AS "recipeId", v.number, coalesce(w.yaml, v.yaml) AS yaml,
            coalesce(w.hash, v.hash) AS hash, v.created_at AS "createdAt"
          FROM recipe_revision v LEFT JOIN recipe_revision_rewrite w ON w.revision_id = v.id
          WHERE v.id = ${id} AND v.recipe_id = ${recipe}
        `.pipe(Rows.oneOr(RevisionRow, () => NotFound.make({ resource: id })));
      }),
    );

  const create = (principal: Principal, input: Catalog.RecipeCreate) =>
    authorizer.run(principal, "recipe.write", {}, () =>
      Effect.gen(function* () {
        const taken = yield* selectRecipes((sql) => sql.and([sql`r.slug = ${input.slug}`]));
        if (taken.length > 0) {
          return yield* Conflict.make({
            code: "slug_taken",
            detail: `A recipe named ${input.slug} already exists.`,
          });
        }
        const { id, event } = yield* insert(input, false);
        const result: Catalog.Recipe = yield* fetchRecipe(id);
        return { result, events: [event] };
      }),
    );

  const update = (principal: Principal, recipe: Ids.RecipeId, input: Catalog.RecipeUpdate) =>
    authorizer.run(principal, "recipe.write", {}, () =>
      Effect.gen(function* () {
        const current = yield* fetchRecipe(recipe);
        if (input.revision !== current.revision) {
          return yield* Conflict.make({
            code: "stale_revision",
            detail: `The recipe changed (revision ${current.revision}, requested ${input.revision}). Reload and retry.`,
          });
        }
        const event = yield* revise(current, {
          name: input.name ?? current.name,
          shareGroups: input.shareGroups ?? current.shareGroups,
          yaml: input.yaml ?? current.latestRevision.yaml,
          builtinHash: current.builtinHash,
        });
        const result: Catalog.Recipe = yield* fetchRecipe(recipe);
        return { result, events: [event] };
      }),
    );

  const remove = (principal: Principal, recipe: Ids.RecipeId) =>
    authorizer.run(principal, "recipe.write", {}, () =>
      Effect.gen(function* () {
        const sql = yield* WriteSql;
        yield* fetchRecipe(recipe);
        const units = yield* sql`
          SELECT count(*) AS count FROM unit WHERE recipe_id = ${recipe} AND deleted_at IS NULL
        `.pipe(Rows.count);
        if (units > 0) {
          return yield* Conflict.make({
            code: "recipe_in_use",
            detail: `${units} ${units === 1 ? "unit still uses" : "units still use"} this recipe.`,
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

  /**
   * Saves the shipped recipes at boot: a slug that never existed is added, and one nobody edited
   * gains a revision when its shipped YAML changed. A deleted or edited recipe, or one that only
   * shares the slug, is left as it is; no server moves to the new revision.
   */
  const seed = (builtins: ReadonlyArray<Catalog.RecipeCreate>) =>
    authorizer.runSystem("built-in recipes", "recipe.write", {}, () =>
      Effect.gen(function* () {
        const sql = yield* WriteSql;
        const slugs = yield* sql`SELECT DISTINCT slug AS id FROM recipe`.pipe(Rows.ids);
        const known = new Set(Arr.map(slugs, ({ id }) => id));
        const live = yield* selectRecipes((where) => where.and([]));
        const added: Array<string> = [];
        const updated: Array<string> = [];
        const events: Array<ReturnType<typeof resourceChanged>> = [];
        for (const builtin of builtins) {
          const current = live.find(({ slug }) => slug === builtin.slug);
          const builtinHash = hashOf(builtin.yaml);
          if (!known.has(builtin.slug)) {
            const { event } = yield* insert(builtin, true);
            events.push(event);
            added.push(builtin.slug);
          } else if (
            current !== undefined &&
            current.builtinHash === current.latestRevision.hash &&
            current.builtinHash !== builtinHash
          ) {
            const name = isRenamed(current) ? current.name : builtin.name;
            const { shareGroups } = current;
            const next = { name, shareGroups, yaml: builtin.yaml, builtinHash };
            const event = yield* revise(current, next);
            events.push(event);
            updated.push(builtin.slug);
          }
        }
        return { result: { added, updated }, events };
      }).pipe(Effect.catchTags({ Invalid: Effect.die })),
    );

  return { list, get, revisions, revision, create, update, delete: remove, seed };
});
