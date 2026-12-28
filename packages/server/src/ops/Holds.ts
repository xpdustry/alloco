import { Events, Ids } from "@alloco/contract";
import { resourceChanged } from "@alloco/core/events/EventDrafts.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { WriteSql } from "#store/WriteSql.ts";

import { ownerOf, unitLock } from "./Locks.ts";
import { OperationBusy } from "./OperationErrors.ts";

const HolderRow = Schema.Struct({ id: Ids.OperationId });
const UnitRow = Schema.Struct({ id: Ids.UnitId });
const RestoredRow = Schema.Struct({
  id: Ids.VolumeId,
  revision: Schema.Int,
  scope: Events.EventScope,
});

class OperationUnitHold {
  readonly #unitId: Ids.UnitId;
  readonly #operationId: Ids.OperationId;

  constructor(unitId: Ids.UnitId, operationId: Ids.OperationId) {
    this.#unitId = unitId;
    this.#operationId = operationId;
  }

  get unitId() {
    return this.#unitId;
  }
  get operationId() {
    return this.#operationId;
  }
}

export type { OperationUnitHold };

const verifyUnit = (operationId: Ids.OperationId, unitId: Ids.UnitId) =>
  Effect.flatMap(ownerOf(unitLock(unitId)), (owner) =>
    owner === operationId
      ? Effect.void
      : Effect.fail(
          OperationBusy.make({
            locks: [unitLock(unitId)],
            ...(owner === null ? {} : { operations: [owner] }),
          }),
        ),
  );

export const recheck = (hold: OperationUnitHold) => verifyUnit(hold.operationId, hold.unitId);

export const holdUnit =
  (readDb: ReadDb["Service"], operationId: Ids.OperationId) => (unitId: Ids.UnitId) =>
    Effect.map(
      readDb.read(verifyUnit(operationId, unitId)),
      () => new OperationUnitHold(unitId, operationId),
    );

export type HoldUnit = ReturnType<typeof holdUnit>;

export const holderOf = (unitId: Ids.UnitId) =>
  ReadSql.use((sql) =>
    sql`
      SELECT operation_id AS id FROM operation_lock WHERE resource_key = ${unitLock(unitId)}
      UNION ALL
      SELECT s.operation_id AS id FROM operation_step s
      JOIN operation o ON o.id = s.operation_id AND o.finished_at IS NULL
      WHERE s.writer_states_json <> '[]' AND EXISTS (
        SELECT 1 FROM json_each(s.writer_states_json) w
        WHERE json_extract(w.value, '$.writer') = ${unitId}
      )
      LIMIT 1
    `.pipe(
      Rows.all(HolderRow),
      Effect.map((rows) => rows[0]?.id ?? null),
    ),
  );

export const unitsOf = (operationId: Ids.OperationId) =>
  ReadSql.use((sql) =>
    sql`
      SELECT substr(resource_key, 6) AS id FROM operation_lock
      WHERE operation_id = ${operationId} AND resource_key GLOB 'unit:*'
      UNION
      SELECT json_extract(w.value, '$.writer') AS id
      FROM operation_step s, json_each(s.writer_states_json) w
      WHERE s.operation_id = ${operationId}
    `.pipe(Rows.all(UnitRow), Effect.map(Arr.map((row) => row.id))),
  );

/** A volume names the restore that holds it, so taking and letting go of its lock changes it. */
const restoredVolumes = (operationId: Ids.OperationId, now: number) =>
  ReadSql.use((sql) =>
    sql`
      SELECT v.id, v.revision, o.scope FROM operation o
      JOIN operation_lock l ON l.operation_id = o.id
      JOIN volume v ON l.resource_key = 'vol:' || v.id
      WHERE o.id = ${operationId} AND o.kind = 'volume.restore'
    `.pipe(
      Rows.all(RestoredRow),
      Effect.map(
        Arr.map(({ id, revision, scope }) =>
          resourceChanged({ scope, resourceId: id, revision, kind: "volume", now }),
        ),
      ),
    ),
  );

export const changes = Effect.fnUntraced(function* (operationId: Ids.OperationId, now: number) {
  const units = yield* unitsOf(operationId);
  const events = yield* restoredVolumes(operationId, now);
  return { units, events };
});

export const release = Effect.fnUntraced(function* (operationId: Ids.OperationId, now: number) {
  const sql = yield* WriteSql;
  const changed = yield* changes(operationId, now);
  yield* sql`DELETE FROM operation_lock WHERE operation_id = ${operationId}`;
  return changed;
});
