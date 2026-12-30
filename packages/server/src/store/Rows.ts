import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { NotFound } from "./StoreErrors.ts";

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

/** The rows of a `.values` statement by their first column, without it. */
export const byFirst = (rows: ReadonlyArray<ReadonlyArray<unknown>>) => {
  const grouped = new Map<string, Array<ReadonlyArray<unknown>>>();
  for (const [first, ...rest] of rows) {
    const key = String(first);
    const group = grouped.get(key);
    if (group === undefined) grouped.set(key, [rest]);
    else group.push(rest);
  }
  return grouped;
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
