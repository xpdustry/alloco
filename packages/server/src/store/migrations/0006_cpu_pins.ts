import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";

const statements: ReadonlyArray<string> = [
  // The logical cores a unit's container is pinned to, as a JSON array of ascending indices. NULL
  // lets it run on any core, as every unit made before this migration does.
  `ALTER TABLE unit ADD COLUMN cpu_pins_json TEXT
   CHECK (cpu_pins_json IS NULL OR json_valid(cpu_pins_json))`,
];

export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* Effect.forEach(statements, (statement) => sql.unsafe(statement), {
    concurrency: 1,
    discard: true,
  });
});
