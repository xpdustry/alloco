/** Who reads the operations, alerts and history of a place, and the pages of them they get. */
import { Access, Ids, type Runtime } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { SqlError, Statement } from "effect/sql";

import type { Viewer } from "#access/Authorizer.ts";
import { type Query, ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";

const isTenantScope = Schema.is(Access.TenantScope);

/** `live` is the place itself, or for a deleted one, the nearest place above it that is not. */
const PlaceRow = Schema.Struct({
  scope: Access.TenantScope,
  live: Access.TenantScope,
  org: Ids.OrgId,
  project: Schema.NullOr(Ids.ProjectId),
  unit: Schema.NullOr(Ids.UnitId),
});

const places = (where: (sql: Query) => Statement.Fragment) =>
  ReadSql.use(
    (sql) => sql`
      SELECT * FROM (
        SELECT 'org:' || id AS scope, 'org:' || id AS live, id AS org, NULL AS project,
          NULL AS unit
        FROM organisation
        UNION ALL
        SELECT 'project:' || id,
          CASE WHEN deleted_at IS NULL THEN 'project:' || id ELSE 'org:' || organisation_id END,
          organisation_id, id, NULL
        FROM project
        UNION ALL
        SELECT 'unit:' || u.id,
          CASE WHEN p.deleted_at IS NOT NULL THEN 'org:' || p.organisation_id
            WHEN u.deleted_at IS NOT NULL THEN 'project:' || p.id ELSE 'unit:' || u.id END,
          p.organisation_id, p.id, u.id
        FROM unit u JOIN project p ON p.id = u.project_id
      ) WHERE ${where(sql)}
    `,
  ).pipe(Rows.all(PlaceRow));

/** The organisation, project and server of `scope`, or none for the node. */
export const placeOf = (scope: string) =>
  Effect.map(
    places((sql) => sql`scope = ${scope}`),
    ([place]) => place,
  );

export const liveScopeOf = (scope: Access.TenantScope) =>
  Effect.map(placeOf(scope), (place) => place?.live ?? scope);

const readsLive = (viewer: Viewer, scope: Access.TenantScope | "node") => {
  const decide = () => {
    const place = Access.parseScope(scope);
    if (scope === "node") return viewer.decide({ action: "node.operations.read", targets: {} });
    return place.kind === "unit"
      ? viewer.decide({ action: "power.read", targets: { unit: place.id } })
      : viewer.decide({ action: "config.read", targets: { scope } });
  };
  return Effect.map(decide(), ({ status }) => status === "allow");
};

/** Whether `viewer` reads what is filed on `scope`. */
export const readsOperationsOn = (
  viewer: Viewer,
  scope: string,
): Effect.Effect<boolean, SqlError.SqlError, ReadSql> => {
  if (scope === "node") return readsLive(viewer, scope);
  return isTenantScope(scope)
    ? Effect.flatMap(liveScopeOf(scope), (live) => readsLive(viewer, live))
    : Effect.succeed(false);
};

/** The scopes at or under `place` whose operations `viewer` reads, or on the whole node. */
export const readableScopes = Effect.fn("ScopedPages.readableScopes")(function* (
  viewer: Viewer,
  place: Runtime.Place | undefined,
): Effect.fn.Return<ReadonlyArray<string>, SqlError.SqlError, ReadSql> {
  const parsed = place === undefined ? undefined : Access.parseScope(place);
  const node =
    (parsed === undefined || parsed.kind === "node") && (yield* readsLive(viewer, "node"))
      ? ["node"]
      : [];
  if (parsed?.kind === "node") return node;
  const placed = yield* places((sql) => {
    if (parsed === undefined) return sql`1 = 1`;
    if (parsed.kind === "org") return sql`org = ${parsed.id}`;
    return parsed.kind === "project" ? sql`project = ${parsed.id}` : sql`scope = ${place}`;
  });
  const read = yield* Effect.filter(placed, ({ live }) => readsLive(viewer, live), {
    concurrency: 1,
  });
  return [...node, ...Arr.map(read, ({ scope }) => scope)];
});

const encodeScopes = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));

/**
 * The ids of the newest rows filed on `scopes`. Each scope has an index in the page's order, so it
 * reads at most a page of rows from each. A `before` the caller cannot see gives an empty page.
 */
export const page = Effect.fn("ScopedPages.page")(function* <Id>(options: {
  readonly from: "operation" | "history_entry" | "alert";
  readonly id: Schema.Decoder<Id>;
  readonly scopes: ReadonlyArray<string>;
  readonly where: Statement.Fragment;
  /** What the caller may see of the scopes, for `before` too. */
  readonly visible?: Statement.Fragment;
  readonly before: Id | undefined;
  readonly limit: number;
}) {
  const sql = yield* ReadSql;
  const { from, scopes, where, visible = sql`1 = 1`, before, limit } = options;
  const [scope, at, tie] = {
    operation: ["scope", "created_at", "id"],
    history_entry: ["place", "at", "seq"],
    alert: ["scope", "raised_at", "id"],
  }[from].map(sql.literal);
  const table = sql.literal(from);
  const allowed = yield* Effect.orDie(encodeScopes(scopes));
  const after =
    before === undefined
      ? sql`1 = 1`
      : sql`(i.${at}, i.${tie}) < (
          SELECT i.${at}, i.${tie} FROM ${table} i WHERE i.id = ${before} AND ${visible}
            AND i.${scope} IN (SELECT value FROM json_each(${allowed}))
        )`;
  const rows = yield* sql`
    SELECT r.id FROM json_each(${allowed}) AS s
    JOIN ${table} r ON r.id IN (
      SELECT i.id FROM ${table} i
      WHERE i.${scope} = s.value AND ${visible} AND ${where} AND ${after}
      ORDER BY i.${at} DESC, i.${tie} DESC LIMIT ${limit + 1}
    )
    ORDER BY r.${at} DESC, r.${tie} DESC LIMIT ${limit + 1}
  `.pipe(Rows.all(Schema.Struct({ id: options.id })));
  const ids = Arr.map(Arr.take(rows, limit), (row) => row.id);
  return { ids, nextBefore: rows.length > limit ? (ids.at(-1) ?? null) : null };
});
