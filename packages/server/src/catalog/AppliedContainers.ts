/** Each unit's recorded container (`unit.applied_container_id`): what tells its server from a copy (`UnitContainer.holdingOf`). */
import type { Ids } from "@alloco/contract";
import type { EngineShape } from "@alloco/runtime/engine/EngineTypes.ts";
import { inspectUnitContainer } from "@alloco/runtime/engine/UnitContainer.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";

const Row = Schema.Struct({ id: Schema.String, container: Schema.String });
const OneRow = Schema.Struct({ container: Schema.NullOr(Schema.String) });

/** Every unit's, deleted ones included: their containers are still theirs. */
export const all = ReadSql.use((sql) =>
  sql`
    SELECT id, applied_container_id AS container FROM unit WHERE applied_container_id IS NOT NULL
  `.pipe(
    Rows.all(Row),
    Effect.map(
      (rows): ReadonlyMap<string, string> => new Map(rows.map((row) => [row.id, row.container])),
    ),
  ),
);

/** The unit's, or `null` when none is recorded. */
export const of = (unitId: string) =>
  ReadSql.use((sql) =>
    sql`SELECT applied_container_id AS container FROM unit WHERE id = ${unitId}`.pipe(
      Rows.oneOption(OneRow),
      Effect.map((row) =>
        Option.getOrNull(Option.flatMapNullishOr(row, (found) => found.container)),
      ),
    ),
  );

/** The unit's container as the engine shows it now, or `null` without one. */
export const inspect = (engine: EngineShape, readDb: ReadDb["Service"], unitId: Ids.UnitId) =>
  readDb.read(of(unitId)).pipe(
    Effect.flatMap((recorded) => inspectUnitContainer(engine, unitId, recorded)),
    Effect.map(Option.getOrNull),
  );
