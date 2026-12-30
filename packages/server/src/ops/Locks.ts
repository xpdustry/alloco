import { Ids } from "@alloco/contract";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import * as Arr from "effect/Array";
import type * as Brand from "effect/Brand";
import * as Clock from "effect/Clock";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { WriteSql } from "#store/WriteSql.ts";

import { OperationBusy } from "./OperationErrors.ts";
import type { StepContext } from "./StepDefinitions.ts";

const VOLUME_PREFIX = "vol:";

export const ResourceLockKey = Schema.Union([
  Schema.TemplateLiteral(["unit:", Ids.UnitId]),
  Schema.TemplateLiteral([VOLUME_PREFIX, Ids.VolumeId]),
  Schema.Literal("node:builds"),
]);
export type ResourceLockKey = typeof ResourceLockKey.Type;

export type RestoreLocks = Arr.NonEmptyReadonlyArray<ResourceLockKey> & Brand.Brand<"RestoreLocks">;

export const unitLock = (unit: Ids.UnitId): ResourceLockKey => `unit:${unit}`;
export const volumeLock = (volume: Ids.VolumeId): ResourceLockKey => `${VOLUME_PREFIX}${volume}`;
export const nodeBuildsLock: ResourceLockKey = "node:builds";

export const volumesOf = (keys: ReadonlyArray<ResourceLockKey>) =>
  Arr.filterMap(keys, (key) =>
    Str.startsWith(VOLUME_PREFIX)(key)
      ? Result.succeed(key.slice(VOLUME_PREFIX.length))
      : Result.failVoid,
  );

const HeldRow = Schema.Struct({ resource_key: ResourceLockKey, operation_id: Ids.OperationId });
const KeyRow = Schema.Struct({ resource_key: ResourceLockKey });

const keysOf = (rows: ReadonlyArray<{ readonly resource_key: ResourceLockKey }>) =>
  Arr.map(rows, (row) => row.resource_key);

const busy = (held: ReadonlyArray<typeof HeldRow.Type>) =>
  OperationBusy.make({
    locks: Arr.sort(keysOf(held), Str.Order),
    operations: Arr.sort(Arr.dedupe(Arr.map(held, (row) => row.operation_id)), Str.Order),
  });

const heldFor = (keys: ReadonlyArray<ResourceLockKey>) =>
  ReadSql.use((sql) =>
    sql`SELECT resource_key, operation_id FROM operation_lock WHERE ${sql.in("resource_key", keys)}`.pipe(
      Rows.all(HeldRow),
    ),
  );

export const ownerOf = (key: ResourceLockKey) =>
  Effect.map(heldFor([key]), (held) => held[0]?.operation_id ?? null);

export const canTake = (operation: Ids.OperationId, owner: Ids.OperationId | null) =>
  owner === null || owner === operation;

export const acquire = Effect.fn("Locks.acquire")(function* (
  operationId: Ids.OperationId,
  keys: ReadonlyArray<ResourceLockKey>,
  now: number,
) {
  const sql = yield* WriteSql;
  const wanted = Arr.dedupe(keys);
  if (wanted.length === 0) return;
  const held = yield* heldFor(wanted);
  const conflicts = Arr.filter(held, (row) => !canTake(operationId, row.operation_id));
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

const areFree = (operationId: Ids.OperationId, keys: ReadonlyArray<ResourceLockKey>) =>
  Effect.map(heldFor(keys), (held) => held.every((row) => canTake(operationId, row.operation_id)));

/** Takes `keys` together, so that two waits never hold what the other needs, for the step's operation once all are free. `wanted` can fail to end the wait. */
export const waitFor = Effect.fn("Locks.waitFor")(function* <E>(
  context: Pick<StepContext, "operationId" | "commitStepData">,
  keys: ReadonlyArray<ResourceLockKey>,
  wanted: Effect.Effect<unknown, E, ReadSql>,
  every: Duration.Input,
) {
  const readDb = yield* ReadDb;
  const take = context
    .commitStepData(
      Effect.flatMap(Clock.currentTimeMillis, (now) =>
        Effect.as(acquire(context.operationId, keys, now), { result: true }),
      ),
    )
    .pipe(Effect.catchTags({ OperationBusy: () => Effect.succeed(false) }));
  // Reads until they are free, so a long wait does not queue writes.
  yield* readDb.read(Effect.andThen(wanted, areFree(context.operationId, keys))).pipe(
    Effect.flatMap((free) => (free ? take : Effect.succeed(false))),
    Effect.withTracerEnabled(false),
    Loops.repeat({ until: (taken: boolean) => taken, schedule: Schedule.spaced(every) }),
  );
});

/** Lets another build start. A step that lets go of its servers answers `releasesLocks` instead. */
export const releaseBuildSlot = (operationId: Ids.OperationId) =>
  WriteSql.use(
    (sql) =>
      sql`DELETE FROM operation_lock WHERE operation_id = ${operationId} AND resource_key = ${nodeBuildsLock}`,
  ).pipe(Effect.asVoid);

export const heldKeys = ReadSql.use(
  (sql) => sql`SELECT resource_key FROM operation_lock ORDER BY resource_key`,
).pipe(Rows.all(KeyRow), Effect.map(keysOf));

/** Fails with `OperationBusy` if any key is held by an active operation. */
export const assertUnlocked = Effect.fn("Locks.assertUnlocked")(function* (
  keys: ReadonlyArray<ResourceLockKey>,
) {
  const wanted = Arr.dedupe(keys);
  if (wanted.length === 0) return;
  const held = yield* heldFor(wanted);
  if (held.length > 0) return yield* busy(held);
});
