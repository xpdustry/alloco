/**
 * Tracks which operation holds a unit: either via a `unit:` lock or via an unfinished step's
 * `writer_states_json`. Operations that stop or pause writers lock them as well; the journal still
 * holds a writer a step stopped without its lock, as older recipe runs did. While held, only that
 * operation may start, stop, or unpause the unit.
 */
import { Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import * as Rows from "#store/Rows.ts";

import { unitLock } from "./Locks.ts";

const HolderRow = Schema.Struct({ id: Ids.OperationId });
const UnitRow = Schema.Struct({ id: Ids.UnitId });

/** The operation holding the unit's `unit:` lock, if any; the journal's half is not consulted. */
export const lockerOf = (unitId: Ids.UnitId) =>
  SqlClient.SqlClient.use((sql) =>
    sql`SELECT operation_id AS id FROM operation_lock WHERE resource_key = ${unitLock(unitId)}`.pipe(
      Rows.all(HolderRow),
      Effect.map((rows) => rows[0]?.id ?? null),
    ),
  );

export const holderOf = (unitId: Ids.UnitId) =>
  SqlClient.SqlClient.use((sql) =>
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
  SqlClient.SqlClient.use((sql) =>
    sql`
      SELECT substr(resource_key, 6) AS id FROM operation_lock
      WHERE operation_id = ${operationId} AND resource_key GLOB 'unit:*'
      UNION
      SELECT json_extract(w.value, '$.writer') AS id
      FROM operation_step s, json_each(s.writer_states_json) w
      WHERE s.operation_id = ${operationId}
    `.pipe(Rows.all(UnitRow), Effect.map(Arr.map((row) => row.id))),
  );
