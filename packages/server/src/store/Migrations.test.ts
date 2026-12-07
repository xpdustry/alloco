/**
 * The schema's way forward (see `Schema.ts`): a shipped migration keeps building the DDL it
 * shipped, and a database any older migration set built, with data in it, migrates to the
 * current schema through the real boot path.
 */
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import * as SqliteMigrator from "@effect/sql-sqlite-node/SqliteMigrator";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { Reactivity } from "effect/reactivity";
import { SqlClient } from "effect/sql";

import * as Preflight from "./Preflight.ts";
import { FROZEN_THROUGH, LATEST_MIGRATION, migrationsThrough } from "./Schema.ts";
import * as TestStore from "./TestStore.ts";

/** Migrations `1` to `last`. */
const through = (last: number) => Array.from({ length: last }, (_, index) => index + 1);

/** A database file in `directory` that the migrations up to `id` built, as that build left it. */
const builtThrough = Effect.fn("builtThrough")(function* (directory: string, id: number) {
  const fs = yield* FileSystem.FileSystem;
  // As the store makes it: private, whatever the umask.
  yield* fs.writeFile(TestStore.databaseFile(directory), new Uint8Array(), { mode: 0o600 });
  yield* fs.chmod(TestStore.databaseFile(directory), 0o600);
  yield* Effect.scoped(
    Effect.gen(function* () {
      const sql = yield* SqliteClient.make({ filename: TestStore.databaseFile(directory) });
      yield* SqliteMigrator.run({ loader: migrationsThrough(id) }).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
      );
    }),
  ).pipe(Effect.provide(Reactivity.layer), Effect.orDie);
});

const withFile = <A>(file: string, use: (db: NodeSqlite.DatabaseSync) => A) => {
  const db = new NodeSqlite.DatabaseSync(file);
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
      .prepare(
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
 * Rows only migration 1's tables are sure to have: kept valid for the oldest migration set
 * still tested. A row each migration must carry forward untouched.
 */
const SEED = [
  `INSERT INTO persons (id, username, password_hash, node_admin, created_at, updated_at)
   VALUES ('per_00000000000000000000000001', 'ada', 'hash', 1, 1, 1)`,
  `INSERT INTO sessions (id, person_id, secret_hash, created_at, last_seen_at, expires_at)
   VALUES ('ses_00000000000000000000000001', 'per_00000000000000000000000001', 's', 1, 1, 2)`,
  `INSERT INTO organisations
     (id, name, budget_cpu_millis, budget_memory_bytes, budget_disk_bytes, created_at, updated_at)
   VALUES ('org_00000000000000000000000001', 'acme', 1000, 1048576, NULL, 1, 1)`,
];

const rowCounts = (file: string) =>
  withFile(file, (db) =>
    Object.fromEntries(
      db
        .prepare(
          "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .all()
        .map((row) => String(row["name"]))
        .filter((name) => name !== "effect_sql_migrations")
        .map((name) => [name, db.prepare(`SELECT count(*) AS n FROM "${name}"`).get()?.["n"]]),
    ),
  );

layer(TestStore.platform, { buildPerTest: true })("store/Migrations", (it) => {
  it.effect.each(through(FROZEN_THROUGH))("migration %i still builds the schema it shipped", (id) =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      yield* builtThrough(directory, id);
      const ddl = ddlOf(TestStore.databaseFile(directory));
      const fs = yield* FileSystem.FileSystem;
      const shipped = NodeURL.fileURLToPath(
        new URL(`schema/${String(id).padStart(4, "0")}.sql`, import.meta.url),
      );
      if (!(yield* fs.exists(shipped))) {
        // Freezing a release writes its schema once; the run fails until it is committed.
        yield* fs.makeDirectory(NodePath.dirname(shipped), { recursive: true });
        yield* fs.writeFileString(shipped, ddl);
        return assert.fail(`wrote ${shipped}: review it and commit it with the freeze`);
      }
      const frozen = yield* fs.readFileString(shipped);
      assert.strictEqual(
        ddl,
        frozen,
        `migration ${id} shipped: change the schema in a new migration instead`,
      );
    }),
  );

  it("freezes no migration this build does not have", () => {
    assert.isAtMost(FROZEN_THROUGH, LATEST_MIGRATION);
  });

  it.effect.each(through(LATEST_MIGRATION))(
    "migrates the database migrations 1 to %i built, with its data, to the current schema",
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
        const violations = withFile(file, (db) => db.prepare("PRAGMA foreign_key_check").all());
        assert.deepStrictEqual(violations, []);
        // What it migrated to is what a new installation gets.
        const fresh = yield* TestStore.dataDir;
        yield* builtThrough(fresh, LATEST_MIGRATION);
        assert.strictEqual(ddlOf(file), ddlOf(TestStore.databaseFile(fresh)));
      }),
  );
});
