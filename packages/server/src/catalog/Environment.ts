/** Unit environment reader shared by container starts, recipe workers, and managed-file templates. */
import { Access, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Order from "effect/Order";
import * as Schema from "effect/Schema";

import * as Writes from "#access/Writes.ts";
import { ReadSql } from "#store/ReadSql.ts";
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
  unit: Ids.UnitId,
  isOwn: Schema.BooleanFromBit,
  key: Schema.String,
  value: Schema.NullOr(Schema.String),
  version: Schema.NullOr(Ids.SecretVersionId),
});

const entriesOf = (rows: ReadonlyArray<typeof Row.Type>, own: boolean) =>
  rows
    .filter(({ isOwn }) => isOwn === own)
    .map(({ key, value, version }): Entry => ({
      key,
      value: version === null ? { kind: "value", value: value ?? "" } : { kind: "secret", version },
    }));

/** The environment of each of `units`; one without variables, or deleted, is left out. */
export const readMany = (units: ReadonlyArray<Ids.UnitId>) =>
  ReadSql.use((sql) =>
    sql`
      SELECT u.id AS unit, v.unit_id IS NOT NULL AS isOwn, v.key, v.value, v.secret_version_id AS version
      FROM unit u JOIN variable v ON v.unit_id = u.id OR v.project_id = u.project_id
      WHERE ${sql.in("u.id", units)} AND u.deleted_at IS NULL
      ORDER BY v.key
    `.pipe(
      Rows.all(Row),
      Effect.map((rows): ReadonlyMap<string, Environment> => {
        const byUnit = Object.entries(Arr.groupBy(rows, (row) => row.unit));
        return new Map(
          byUnit.map(([unit, own]) => [
            unit,
            { own: entriesOf(own, true), project: entriesOf(own, false) },
          ]),
        );
      }),
    ),
  );

export const EMPTY: Environment = { own: [], project: [] };

export const read = (unit: Ids.UnitId) =>
  Effect.map(readMany([unit]), (found) => found.get(unit) ?? EMPTY);

/** Merges `own` over `project` variables, sorted by key. */
export const effective = ({ own, project }: Environment): ReadonlyArray<Entry> => {
  const overridden = new Set(own.map(({ key }) => key));
  const inherited = project.filter(({ key }) => !overridden.has(key));
  return Arr.sortWith([...own, ...inherited], ({ key }) => key, Order.String);
};

export const secretsOf = (entries: ReadonlyArray<Entry>) =>
  entries.flatMap(({ key, value }) =>
    value.kind === "secret" ? [{ key, version: value.version }] : [],
  );

const UnitIdRow = Schema.Struct({ id: Ids.UnitId });

/** A server-only reader cannot see project events. Tell them to refresh without sending any project data. */
export const projectChanges = Effect.fn("Environment.projectChanges")(function* (
  project: Ids.ProjectId,
) {
  const sql = yield* ReadSql;
  const units = yield* sql`
    SELECT id FROM unit WHERE project_id = ${project} AND deleted_at IS NULL
  `.pipe(Rows.all(UnitIdRow));
  return yield* Effect.forEach(
    units,
    ({ id }) => Writes.changed("variables", Access.unitScope(id), id),
    { concurrency: 1 },
  );
});
