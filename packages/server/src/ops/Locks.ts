import { Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import type * as Brand from "effect/Brand";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { WriteSql } from "#store/WriteSql.ts";

import { OperationBusy } from "./OperationErrors.ts";

export const ResourceLockKey = Schema.Union([
  Schema.TemplateLiteral(["unit:", Ids.UnitId]),
  Schema.TemplateLiteral(["vol:", Ids.VolumeId]),
  Schema.Literal("node:builds"),
]);
export type ResourceLockKey = typeof ResourceLockKey.Type;

export type RestoreLocks = Arr.NonEmptyReadonlyArray<ResourceLockKey> & Brand.Brand<"RestoreLocks">;

export const unitLock = (unit: Ids.UnitId): ResourceLockKey => `unit:${unit}`;
export const volumeLock = (volume: Ids.VolumeId): ResourceLockKey => `vol:${volume}`;
export const nodeBuildsLock: ResourceLockKey = "node:builds";

const HeldRow = Schema.Struct({ resource_key: ResourceLockKey, operation_id: Ids.OperationId });
const KeyRow = Schema.Struct({ resource_key: ResourceLockKey });

const keysOf = (rows: ReadonlyArray<{ readonly resource_key: ResourceLockKey }>) =>
  Arr.map(rows, (row) => row.resource_key);

const busy = (held: ReadonlyArray<typeof HeldRow.Type>) =>
  OperationBusy.make({
    locks: Arr.sort(keysOf(held), Str.Order),
    operations: Arr.sort(Arr.dedupe(Arr.map(held, (row) => row.operation_id)), Str.Order),
  });

export const acquire = Effect.fn("Locks.acquire")(function* (
  operationId: Ids.OperationId,
  keys: ReadonlyArray<ResourceLockKey>,
  now: number,
) {
  const sql = yield* WriteSql;
  const wanted = Arr.dedupe(keys);
  if (wanted.length === 0) return;
  const held = yield* sql`
    SELECT resource_key, operation_id FROM operation_lock WHERE ${sql.in("resource_key", wanted)}
  `.pipe(Rows.all(HeldRow));
  const conflicts = Arr.filter(held, (row) => row.operation_id !== operationId);
  if (conflicts.length > 0) return yield* busy(conflicts);
  yield* Effect.forEach(
    wanted,
    (key) => sql`
      INSERT INTO operation_lock (resource_key, operation_id, acquired_at)
      VALUES (${key}, ${operationId}, ${now})
      ON CONFLICT (resource_key) DO NOTHING
    `,
    { concurrency: 1, discard: true },
  );
});

export const releaseForOperation = (operationId: Ids.OperationId) =>
  WriteSql.use((sql) => sql`DELETE FROM operation_lock WHERE operation_id = ${operationId}`).pipe(
    Effect.asVoid,
  );

export const listForOperation = (operationId: Ids.OperationId) =>
  ReadSql.use(
    (sql) => sql`
      SELECT resource_key FROM operation_lock WHERE operation_id = ${operationId}
      ORDER BY resource_key
    `,
  ).pipe(Rows.all(KeyRow), Effect.map(keysOf));

export const heldKeys = ReadSql.use(
  (sql) => sql`SELECT resource_key FROM operation_lock ORDER BY resource_key`,
).pipe(Rows.all(KeyRow), Effect.map(keysOf));

/** Fails with `OperationBusy` if any key is held by an active operation. */
export const assertUnlocked = Effect.fn("Locks.assertUnlocked")(function* (
  keys: ReadonlyArray<ResourceLockKey>,
) {
  const sql = yield* ReadSql;
  const wanted = Arr.dedupe(keys);
  if (wanted.length === 0) return;
  const held = yield* sql`
    SELECT resource_key, operation_id FROM operation_lock WHERE ${sql.in("resource_key", wanted)}
  `.pipe(Rows.all(HeldRow));
  if (held.length > 0) return yield* busy(held);
});
