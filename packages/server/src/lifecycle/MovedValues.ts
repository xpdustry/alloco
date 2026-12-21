/**
 * Switching recipe revisions can replace server variables. Compare the submitted values to
 * recognise retries, then check each variable's revision before committing the switch.
 */
import type { Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import { Conflict } from "#store/Errors.ts";
import * as Rows from "#store/Rows.ts";

import type { StoredVariable } from "./UnitSpecs.ts";

/** Each sent key's variable revision when the move was planned, or `null` where it had none. */
export const Basis = Schema.Record(Schema.String, Schema.NullOr(Schema.Int));
export type Basis = typeof Basis.Type;

const DigestRow = Schema.Struct({ digest: Schema.String });
const RevisionRow = Schema.Struct({ key: Schema.String, revision: Schema.Int });

/**
 * The values as a repeat compares them, by key: a plain one as sent, a secret by its sealed
 * version's keyed digest, so another secret is another request and no plaintext is hashed.
 */
export const repeatOf = Effect.fn("MovedValues.repeatOf")(function* (
  values: ReadonlyArray<StoredVariable>,
) {
  const sql = yield* SqlClient.SqlClient;
  const pairs = yield* Effect.forEach(
    values,
    (value) =>
      value.kind === "value"
        ? Effect.succeed([value.key, value.value] as const)
        : sql`SELECT digest FROM secret_version WHERE id = ${value.secretVersionId}`.pipe(
            Rows.one(DigestRow),
            Effect.map((row) => [value.key, row.digest] as const),
          ),
    { concurrency: 1 },
  );
  return Object.fromEntries(pairs);
});

const revisionsOf = Effect.fn("MovedValues.revisionsOf")(function* (unit: Ids.UnitId) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`SELECT key, revision FROM variable WHERE unit_id = ${unit}`.pipe(
    Rows.all(RevisionRow),
  );
  return new Map(Arr.map(rows, (row) => [row.key, row.revision] as const));
});

/** The basis of the values sent with a move of `unit`. */
export const basisOf = Effect.fn("MovedValues.basisOf")(function* (
  unit: Ids.UnitId,
  values: ReadonlyArray<{ readonly key: string }>,
) {
  const revisions = yield* revisionsOf(unit);
  return Object.fromEntries(
    Arr.map(values, (value) => [value.key, revisions.get(value.key) ?? null] as const),
  );
});

/** Whether a move of `unit` sending `values` replaces a secret of its own with any of them. */
export const replacesSecret = Effect.fn("MovedValues.replacesSecret")(function* (
  unit: Ids.UnitId,
  values: ReadonlyArray<{ readonly key: string }>,
) {
  const sql = yield* SqlClient.SqlClient;
  const keys = Arr.map(values, ({ key }) => key);
  const held = yield* sql`
    SELECT count(*) AS count FROM variable
    WHERE unit_id = ${unit} AND kind = 'secret' AND ${sql.in("key", keys)}
  `.pipe(Rows.count);
  return held > 0;
});

/** Refuses the move when a value it would replace was saved, added or removed since `basis`. */
export const refuseSavedMeanwhile = Effect.fn("MovedValues.refuseSavedMeanwhile")(function* (
  unit: Ids.UnitId,
  basis: Basis,
) {
  const revisions = yield* revisionsOf(unit);
  for (const [key, revision] of Object.entries(basis)) {
    if ((revisions.get(key) ?? null) === revision) continue;
    return yield* Conflict.make({
      code: "stale_revision",
      detail: `${key} changed since the move was asked for. Check it, then move again.`,
    });
  }
});
