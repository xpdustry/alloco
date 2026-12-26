import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

const CONTROL = /[\p{Cc}\p{Zl}\p{Zp}]/gu;
const LONGEST = 64;

const isUnprintable = (name: string) => name.search(CONTROL) !== -1;

/** `name` without control characters, numbered when another row may already have it. */
const freeName = (name: string, taken: ReadonlySet<string>) => {
  const printable = name.replace(CONTROL, "\u{fffd}");
  let free = printable;
  for (let count = 2; taken.has(free); count++) {
    const mark = ` ${count}`;
    free = `${printable.slice(0, LONGEST - mark.length).toWellFormed()}${mark}`;
  }
  return free;
};

const Groups = Schema.fromJsonString(
  Schema.Array(
    Schema.StructWithRest(Schema.Struct({ name: Schema.String }), [
      Schema.Record(Schema.String, Schema.Unknown),
    ]),
  ),
);
const decodeGroups = Schema.decodeEffect(Groups);
const encodeGroups = Schema.encodeEffect(Groups);

export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // The node checks itself again when it starts.
  yield* sql`UPDATE installation SET health_checks_json = '[]'`;
  yield* sql`
    UPDATE health_finding
    SET check_json = json_set(check_json, '$.fix', json_array(json_object('text', check_json ->> '$.fix')))
    WHERE json_type(check_json, '$.fix') = 'text'
  `;
  // Names could hold control characters, which the API refuses to encode now.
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
    const taken = new Set(names);
    for (const name of Arr.filter(names, isUnprintable)) {
      const free = freeName(name, taken);
      taken.add(free);
      yield* sql`UPDATE ${sql(table.name)} SET name = ${free} WHERE name = ${name}`;
    }
  }
  const recipes = yield* sql<{ readonly id: string; readonly groups: string }>`
    SELECT id, share_groups_json AS groups FROM recipe WHERE share_groups_json <> '[]'
  `;
  for (const { id, groups } of recipes) {
    const read = yield* decodeGroups(groups);
    if (!Arr.some(read, (group) => isUnprintable(group.name))) continue;
    const taken = new Set(Arr.map(read, (group) => group.name));
    const cleaned = Arr.map(read, (group) => {
      if (!isUnprintable(group.name)) return group;
      const name = freeName(group.name, taken);
      taken.add(name);
      return { ...group, name };
    });
    const json = yield* encodeGroups(cleaned);
    yield* sql`UPDATE recipe SET share_groups_json = ${json} WHERE id = ${id}`;
  }
});
