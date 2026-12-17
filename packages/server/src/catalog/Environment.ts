/** Unit environment reader shared by container starts, recipe workers, and managed-file templates. */
import { Access, Catalog, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Order from "effect/Order";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import { resourceChanged } from "#events/Drafts.ts";
import * as Rows from "#store/Rows.ts";

export type Value =
  | { readonly kind: "value"; readonly value: string }
  | { readonly kind: "secret"; readonly version: Ids.SecretVersionId };

export interface Entry {
  readonly key: string;
  readonly value: Value;
}

export interface Environment {
  readonly own: ReadonlyArray<Entry>;
  /** Project variables including keys overridden by `own` (templates distinguish project vs unit scope). */
  readonly project: ReadonlyArray<Entry>;
}

/** Maximum combined character length of a unit's decrypted environment variables. */
export const MAX_SERVER_ENV_CHARS = 1024 * 1024;

const Row = Schema.Struct({
  owner: Schema.Literals(["unit", "project"]),
  key: Schema.String,
  kind: Catalog.VariableKind,
  value: Schema.NullOr(Schema.String),
  secret_version_id: Schema.NullOr(Ids.SecretVersionId),
});

const entryOf = (row: typeof Row.Type): Entry => ({
  key: row.key,
  value:
    row.kind === "secret" && row.secret_version_id !== null
      ? { kind: "secret", version: row.secret_version_id }
      : { kind: "value", value: row.value ?? "" },
});

export const read = (unit: Ids.UnitId) =>
  SqlClient.SqlClient.use((sql) =>
    sql`
      SELECT 'unit' AS owner, v.key, v.kind, v.value, v.secret_version_id
      FROM unit u JOIN variable v ON v.unit_id = u.id
      WHERE u.id = ${unit} AND u.deleted_at IS NULL
      UNION ALL
      SELECT 'project' AS owner, v.key, v.kind, v.value, v.secret_version_id
      FROM unit u JOIN variable v ON v.project_id = u.project_id
      WHERE u.id = ${unit} AND u.deleted_at IS NULL
      ORDER BY key
    `.pipe(
      Rows.all(Row),
      Effect.map((rows): Environment => ({
        own: Arr.map(
          Arr.filter(rows, (row) => row.owner === "unit"),
          entryOf,
        ),
        project: Arr.map(
          Arr.filter(rows, (row) => row.owner === "project"),
          entryOf,
        ),
      })),
    ),
  );

const byKey = Order.mapInput(Order.String, (entry: Entry) => entry.key);

/** Merges `own` over `project` variables, sorted by key. */
export const effective = (environment: Environment): ReadonlyArray<Entry> => {
  const own = new Set(Arr.map(environment.own, (entry) => entry.key));
  return Arr.sort(
    [...environment.own, ...Arr.filter(environment.project, (entry) => !own.has(entry.key))],
    byKey,
  );
};

export const secretsOf = (entries: ReadonlyArray<Entry>) =>
  Arr.flatMap(entries, ({ key, value }) =>
    value.kind === "secret" ? [{ key, version: value.version }] : [],
  );

const UnitIdRow = Schema.Struct({ id: Ids.UnitId });

/** A server-only reader cannot see project events. Tell them to refresh without sending any project data. */
export const projectChanges = Effect.fn("Environment.projectChanges")(function* (
  project: Ids.ProjectId,
  now: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const units =
    yield* sql`SELECT id FROM unit WHERE project_id = ${project} AND deleted_at IS NULL`.pipe(
      Rows.all(UnitIdRow),
    );
  return Arr.map(units, ({ id }) =>
    resourceChanged({
      scope: Access.unitScope(id),
      resourceId: id,
      revision: null,
      kind: "variables",
      now,
    }),
  );
});
