/** Each unit's recorded container (`unit.applied_container_id`): what tells its server from a copy (`UnitContainer.holdingOf`). */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import * as Rows from "#store/Rows.ts";

const Row = Schema.Struct({ id: Schema.String, container: Schema.String });
const OneRow = Schema.Struct({ container: Schema.NullOr(Schema.String) });

/** Every unit's, deleted ones included: their containers are still theirs. */
export const all = SqlClient.SqlClient.use((sql) =>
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
  SqlClient.SqlClient.use((sql) =>
    sql`SELECT applied_container_id AS container FROM unit WHERE id = ${unitId}`.pipe(
      Rows.oneOption(OneRow),
      Effect.map((row) =>
        Option.getOrNull(Option.flatMapNullishOr(row, (found) => found.container)),
      ),
    ),
  );
