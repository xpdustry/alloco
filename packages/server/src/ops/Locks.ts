import { Ids } from "@alloco/contract";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import * as Arr from "effect/Array";
import type * as Brand from "effect/Brand";
import * as Clock from "effect/Clock";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { WriteSql } from "#store/WriteSql.ts";

import { OperationBusy } from "./OperationErrors.ts";
import type { StepContext } from "./StepDefinitions.ts";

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

const isFree = (operationId: Ids.OperationId, key: ResourceLockKey) =>
  ReadSql.use((sql) =>
    sql`
      SELECT resource_key, operation_id FROM operation_lock
      WHERE resource_key = ${key} AND operation_id <> ${operationId}
    `.pipe(
      Rows.all(HeldRow),
      Effect.map((held) => held.length === 0),
    ),
  );

/** Takes `key` for the step's operation once it is free. `wanted` can fail to end the wait. */
export const waitFor = Effect.fn("Locks.waitFor")(function* <E>(
  context: Pick<StepContext, "operationId" | "commitStepData">,
  key: ResourceLockKey,
  wanted: Effect.Effect<unknown, E, ReadSql>,
  every: Duration.Input,
) {
  const readDb = yield* ReadDb;
  const take = context
    .commitStepData(
      Effect.flatMap(Clock.currentTimeMillis, (now) =>
        Effect.as(acquire(context.operationId, [key], now), { result: true }),
      ),
    )
    .pipe(Effect.catchTags({ OperationBusy: () => Effect.succeed(false) }));
  // Reads until it is free, so a long wait does not queue writes.
  yield* readDb.read(Effect.andThen(wanted, isFree(context.operationId, key))).pipe(
    Effect.flatMap((free) => (free ? take : Effect.succeed(false))),
    Effect.withTracerEnabled(false),
    Loops.repeat({ until: (taken: boolean) => taken, schedule: Schedule.spaced(every) }),
  );
});

export const release = (operationId: Ids.OperationId, key: ResourceLockKey) =>
  WriteSql.use(
    (sql) =>
      sql`DELETE FROM operation_lock WHERE operation_id = ${operationId} AND resource_key = ${key}`,
  ).pipe(Effect.asVoid);

export const releaseForOperation = (operationId: Ids.OperationId) =>
  WriteSql.use((sql) => sql`DELETE FROM operation_lock WHERE operation_id = ${operationId}`).pipe(
    Effect.asVoid,
  );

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
