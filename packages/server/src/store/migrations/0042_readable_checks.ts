import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

const CONTROL = /[\p{Cc}\p{Zl}\p{Zp}]/gu;

export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // The node checks itself again when it starts.
  yield* sql`UPDATE installation SET health_checks_json = '[]'`;
  yield* sql`
    UPDATE health_finding
    SET check_json = json_set(check_json, '$.fix', json_array(json_object('text', check_json ->> '$.fix')))
    WHERE json_type(check_json, '$.fix') = 'text'
  `;
  // Names could hold control characters, which the API does not encode any more.
  const tables = yield* sql<{ readonly name: string }>`
    SELECT t.name FROM sqlite_schema t JOIN pragma_table_info(t.name) c ON c.name = 'name'
    WHERE t.type = 'table' AND t.name NOT LIKE 'sqlite_%' AND t.name NOT LIKE 'effect_%'
  `;
  for (const table of tables) {
    const rows = yield* sql`SELECT DISTINCT name FROM ${sql(table.name)}`;
    const names = Arr.filter(
      Arr.map(rows, (row) => row["name"]),
      Schema.is(Schema.String),
    );
    for (const name of Arr.filter(names, (each) => each.search(CONTROL) !== -1)) {
      const printable = name.replace(CONTROL, "\u{fffd}");
      yield* sql`UPDATE ${sql(table.name)} SET name = ${printable} WHERE name = ${name}`;
    }
  }
});
