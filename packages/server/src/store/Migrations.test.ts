/**
 * The schema's way forward (see `Schema.ts`): a database any release from the floor on built,
 * with data in it, migrates to the current schema through the real boot path.
 */
import * as BunSqlite from "bun:sqlite";

import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as Preflight from "./Preflight.ts";
import { LATEST_MIGRATION, UPGRADE_FLOOR } from "./Schema.ts";
import * as TestStore from "./TestStore.ts";

/** The oldest schema an upgrade starts from: see `UPGRADE_FLOOR` to raise it. */
const FLOOR = UPGRADE_FLOOR.schema;

/** Each schema from the floor to the latest: grows as migrations are added. */
const STARTS = Array.from({ length: LATEST_MIGRATION - FLOOR + 1 }, (_, index) => FLOOR + index);

const { builtThrough } = TestStore;

const withFile = <A>(file: string, use: (db: BunSqlite.Database) => A) => {
  const db = new BunSqlite.Database(file);
  try {
    return use(db);
  } finally {
    db.close();
  }
};

/** Every table, index, trigger and view, by type and name, its SQL on one line each. */
const ddlOf = (file: string) =>
  withFile(file, (db) =>
    db
      .prepare<Record<string, unknown>, []>(
        `SELECT type, name, sql FROM sqlite_schema
         WHERE name NOT LIKE 'sqlite_%' AND name <> 'effect_sql_migrations' AND sql IS NOT NULL
         ORDER BY type, name`,
      )
      .all()
      .map(
        (row) =>
          `-- ${String(row["type"])} ${String(row["name"])}\n${String(row["sql"]).replaceAll(/\s+/gu, " ")};\n`,
      )
      .join("\n"),
  );

/**
 * Rows only the baseline's tables are sure to have: kept valid for the oldest migration set
 * still tested. A row each migration must carry forward untouched.
 */
const SEED = [
  `INSERT INTO person (id, username, password_hash, created_at, updated_at)
   VALUES ('per_00000000000000000000000001', 'ada', 'hash', 1, 1)`,
  `INSERT INTO session (id, person_id, secret_hash, created_at, last_seen_at, expires_at)
   VALUES ('ses_00000000000000000000000001', 'per_00000000000000000000000001', 's', 1, 1, 2)`,
  `INSERT INTO organisation
     (id, name, budget_cpu_millis, budget_memory_bytes, budget_disk_bytes, created_at, updated_at)
   VALUES ('org_00000000000000000000000001', 'acme', 1000, 1048576, NULL, 1, 1)`,
];

const rowCounts = (file: string) =>
  withFile(file, (db) =>
    Object.fromEntries(
      db
        .prepare<Record<string, unknown>, []>(
          "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .all()
        .map((row) => String(row["name"]))
        .filter((name) => name !== "effect_sql_migrations")
        .map((name) => [
          name,
          db.prepare<Record<string, unknown>, []>(`SELECT count(*) AS n FROM "${name}"`).get()?.[
            "n"
          ],
        ]),
    ),
  );

layer(TestStore.platform, { buildPerTest: true })("store/Migrations", (it) => {
  it.effect.each(STARTS)(
    "migrates the database that the migrations up to %i built, with its data, to the current schema",
    (id) =>
      Effect.gen(function* () {
        const directory = yield* TestStore.dataDir;
        const file = TestStore.databaseFile(directory);
        yield* builtThrough(directory, id);
        withFile(file, (db) => {
          for (const statement of SEED) db.exec(statement);
        });
        const before = rowCounts(file);

        // The real boot: preflight, migrations, key ring.
        yield* TestStore.boot(TestStore.layer(directory))(Effect.void);

        const after = rowCounts(file);
        for (const [table, count] of Object.entries(before)) {
          assert.strictEqual(after[table], count, `rows of ${table}`);
        }
        const report = yield* Preflight.check({ dataDir: directory, depth: "full" });
        assert.deepStrictEqual(report.problems, []);
        assert.strictEqual(report.inspection?.schemaVersion, LATEST_MIGRATION);
        const violations = withFile(file, (db) =>
          db.prepare<Record<string, unknown>, []>("PRAGMA foreign_key_check").all(),
        );
        assert.deepStrictEqual(violations, []);
        // What it migrated to is what a new installation gets.
        const fresh = yield* TestStore.dataDir;
        yield* builtThrough(fresh, LATEST_MIGRATION);
        assert.strictEqual(ddlOf(file), ddlOf(TestStore.databaseFile(fresh)));
      }),
  );
});
