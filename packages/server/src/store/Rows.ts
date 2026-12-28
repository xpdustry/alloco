import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import { Conflict, NotFound } from "./StoreErrors.ts";

/** SQLite integer millisecond epoch decoded as `DateTime.Utc`. */
export const epochDate = Schema.Finite.pipe(
  Schema.decodeTo(
    Schema.DateTimeUtc,
    SchemaTransformation.transform({
      decode: (millis) => DateTime.makeUnsafe(millis),
      encode: (date) => DateTime.toEpochMillis(date),
    }),
  ),
);

/** JSON column decoded through `schema`. */
export const json = <S extends Schema.Top>(schema: S) => Schema.fromJsonString(schema);

/** Row decoders for SQL statements. Schema mismatch dies as a defect because SQL and schema are co-authored. */
type Row<A> = Schema.Decoder<A>;

const decodeRow = <A>(schema: Row<A>) => {
  const decode = Schema.decodeUnknownEffect(schema);
  return (row: unknown) => Effect.orDie(decode(row));
};

export const all =
  <A>(schema: Row<A>) =>
  <E, R>(
    statement: Effect.Effect<ReadonlyArray<unknown>, E, R>,
  ): Effect.Effect<ReadonlyArray<A>, E, R> =>
    Effect.flatMap(statement, (rows) =>
      Effect.forEach(rows, decodeRow(schema), { concurrency: 1 }),
    );

export const oneOption =
  <A>(schema: Row<A>) =>
  <E, R>(
    statement: Effect.Effect<ReadonlyArray<unknown>, E, R>,
  ): Effect.Effect<Option.Option<A>, E, R> =>
    Effect.flatMap(statement, ([row]) =>
      row === undefined ? Effect.succeedNone : Effect.asSome(decodeRow(schema)(row)),
    );

export const one =
  <A>(schema: Row<A>) =>
  <E, R>(statement: Effect.Effect<ReadonlyArray<unknown>, E, R>): Effect.Effect<A, E, R> =>
    Effect.flatMap(statement, (rows) =>
      rows.length === 1
        ? decodeRow(schema)(rows[0])
        : Effect.die(`expected 1 row, got ${rows.length}`),
    );

export const oneOr =
  <A, X>(schema: Row<A>, onNone: () => X) =>
  <E, R>(statement: Effect.Effect<ReadonlyArray<unknown>, E, R>): Effect.Effect<A, E | X, R> =>
    Effect.flatMap(statement, ([row]) =>
      row === undefined ? Effect.fail(onNone()) : decodeRow(schema)(row),
    );

export const firstOr =
  <X>(onNone: () => X) =>
  <A>(rows: ReadonlyArray<A>): Effect.Effect<A, X> => {
    const [row] = rows;
    return row === undefined ? Effect.fail(onNone()) : Effect.succeed(row);
  };

const IdRow = Schema.Struct({ id: Schema.String });
const CountRow = Schema.Struct({ count: Schema.Int });

export const ids = all(IdRow);

export const count = <E, R>(statement: Effect.Effect<ReadonlyArray<unknown>, E, R>) =>
  Effect.map(one(CountRow)(statement), (row) => row.count);

export const orNotFound =
  (resource: string) =>
  <E, R>(statement: Effect.Effect<ReadonlyArray<unknown>, E, R>) =>
    statement.pipe(oneOr(IdRow, () => NotFound.make({ resource })));

export const staleRevision = (resource: string, expected: number) =>
  Conflict.make({
    code: "stale_revision",
    detail: `${resource} changed since revision ${expected}. Reload and retry.`,
  });

export const refuseDuplicateName =
  (detail: string, code: "name_taken" | "already_exists" = "name_taken") =>
  <E, R>(
    statement: Effect.Effect<ReadonlyArray<unknown>, E, R>,
  ): Effect.Effect<void, E | Conflict, R> =>
    Effect.flatMap(statement, (rows) =>
      rows.length === 0 ? Effect.void : Effect.fail(Conflict.make({ code, detail })),
    );
