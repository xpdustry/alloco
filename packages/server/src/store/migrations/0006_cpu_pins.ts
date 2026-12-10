import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";

const statements: ReadonlyArray<string> = [
  // The logical cores a unit's container is pinned to, as a JSON array of ascending indices. NULL
  // lets it run on any core, as every unit made before this migration does.
  `ALTER TABLE unit ADD COLUMN cpu_pins_json TEXT
   CHECK (cpu_pins_json IS NULL OR json_valid(cpu_pins_json))`,
  // Why a halted unit halted: a crash loop, or pins on cores the node no longer offers. NULL
  // whenever the unit is not halted, and on units halted before this migration (crash loops).
  `ALTER TABLE unit ADD COLUMN observed_halt TEXT
   CHECK (observed_halt IN ('crash_loop', 'pins_unavailable'))`,
];

export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* Effect.forEach(statements, (statement) => sql.unsafe(statement), {
    concurrency: 1,
    discard: true,
  });
});
