/**
 * The schema's way forward (see `Schema.ts`): a database any release from the floor on built,
 * with data in it, migrates to the current schema through the real boot path.
 */
import * as BunSqlite from "bun:sqlite";

import { BuiltInRoles } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Preflight from "./Preflight.ts";
import { LATEST_MIGRATION, UPGRADE_FLOOR } from "./Schema.ts";
import * as TestStore from "./TestStore.ts";

/** The oldest schema an upgrade starts from: see `UPGRADE_FLOOR` to raise it. */
const FLOOR = UPGRADE_FLOOR.schema;

/** What a role holds, as it is stored. */
const decodePermissions = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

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

/** The row migration 31 adds to every database: Maintainer. */
const MAINTAINER_ROLE = 1;

const rowsOf = (file: string, query: string) =>
  withFile(file, (db) =>
    db
      .prepare<Record<string, unknown>, []>(query)
      .all()
      .map((row) => ({ ...row })),
  );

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
          const added = table === "role" && id < 31 ? MAINTAINER_ROLE : 0;
          assert.strictEqual(after[table], Number(count) + added, `rows of ${table}`);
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

  it.effect("seeds Maintainer where a custom role held its ID or its name", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      const file = TestStore.databaseFile(directory);
      yield* builtThrough(directory, 30);
      const role = (id: string, org: string | null, name: string) =>
        `INSERT INTO role (id, organisation_id, name, permissions_json, created_at, updated_at)
           VALUES ('${id}', ${org === null ? "NULL" : `'${org}'`}, '${name}', '["console.read"]',
             1, 1)`;
      const acme = "org_00000000000000000000000001";
      withFile(file, (db) => {
        for (const statement of SEED) db.exec(statement);
        db.exec(role("rol_00000000000000000000000008", acme, "Friends"));
        db.exec(role("rol_00000000000000000000000010", null, "Maintainer"));
        db.exec(role("rol_00000000000000000000000011", acme, "Maintainer"));
        db.exec(role("rol_00000000000000000000000012", acme, "Maintainer (custom)"));
        db.exec(`INSERT INTO membership (id, person_id, role_id, scope, created_at)
          VALUES ('mem_00000000000000000000000009', 'per_00000000000000000000000001',
            'rol_00000000000000000000000008', 'org:${acme}', 1)`);
      });

      yield* TestStore.boot(TestStore.layer(directory))(Effect.void);

      const moved = rowsOf(
        file,
        `SELECT r.id, r.name FROM membership m JOIN role r ON r.id = m.role_id
         WHERE m.id = 'mem_00000000000000000000000009'`,
      );
      assert.strictEqual(moved[0]?.["name"], "Friends", "its holder follows the role");
      assert.notStrictEqual(moved[0]?.["id"], "rol_00000000000000000000000008");
      assert.deepStrictEqual(
        rowsOf(
          file,
          `SELECT id, name FROM role
           WHERE id IN ('rol_00000000000000000000000008', 'rol_00000000000000000000000010',
             'rol_00000000000000000000000011', 'rol_00000000000000000000000012')
           ORDER BY id`,
        ),
        [
          { id: "rol_00000000000000000000000008", name: "Maintainer" },
          { id: "rol_00000000000000000000000010", name: "Maintainer (custom)" },
          { id: "rol_00000000000000000000000011", name: "Maintainer (custom 2)" },
          { id: "rol_00000000000000000000000012", name: "Maintainer (custom)" },
        ],
      );
    }),
  );

  it.effect(
    "files alerts on a person's own account, keeping every alert and what Discord showed",
    () =>
      Effect.gen(function* () {
        const directory = yield* TestStore.dataDir;
        const file = TestStore.databaseFile(directory);
        yield* builtThrough(directory, 31);
        const alert = (id: number, scope: string, subject: string) =>
          `INSERT INTO alert (id, kind, severity, scope, subject, summary, raised_at, last_raised_at)
           VALUES ('alr_0000000000000000000000000${id}', 'volume_near_full', 'warning',
             '${scope}', '${subject}', 'Close to full.', ${id}, ${id})`;
        const ada = "per_00000000000000000000000001";
        withFile(file, (db) => {
          for (const statement of SEED) db.exec(statement);
          db.exec(
            alert(1, "unit:unt_00000000000000000000000001", "unit:unt_00000000000000000000000001"),
          );
          db.exec(
            `INSERT INTO integration (id, organisation_id, name, kind, address, created_at, updated_at)
           VALUES ('int_00000000000000000000000001', 'org_00000000000000000000000001', 'hook',
             'cloudflare', 'example.com', 3, 3)`,
          );
          db.exec(
            `INSERT INTO discord_message
             (integration_id, alert_id, message_id, sent_state, sent_occurrences)
           VALUES ('int_00000000000000000000000001', 'alr_00000000000000000000000001', 'm1',
             'open', 1)`,
          );
          assert.throws(() => db.exec(alert(2, `person:${ada}`, "token:t")), /CHECK/u);
        });
        const triggers = `SELECT name, sql FROM sqlite_master
        WHERE type = 'trigger' AND sql LIKE '%alert%' ORDER BY name`;
        const before = rowsOf(file, triggers);

        yield* TestStore.boot(TestStore.layer(directory))(Effect.void);

        withFile(file, (db) => {
          db.exec(
            `INSERT INTO token (id, person_id, name, secret_hash, created_at, expires_at)
           VALUES ('tok_00000000000000000000000001', '${ada}', 'ci', 'h', 1, 9)`,
          );
          db.exec(alert(2, `person:${ada}`, "token:tok_00000000000000000000000001"));
          db.exec(`UPDATE token SET revoked_at = 5 WHERE id = 'tok_00000000000000000000000001'`);
        });
        assert.deepStrictEqual(
          rowsOf(file, triggers).filter((row) => row["name"] !== "token_retire_alerts"),
          before,
          "every trigger that ends alerts is put back as it was",
        );
        assert.deepStrictEqual(
          rowsOf(file, "SELECT id, scope, resolved_at FROM alert ORDER BY id"),
          [
            {
              id: "alr_00000000000000000000000001",
              scope: "unit:unt_00000000000000000000000001",
              resolved_at: null,
            },
            { id: "alr_00000000000000000000000002", scope: `person:${ada}`, resolved_at: 5 },
          ],
          "a revoked token ends its alerts",
        );
        assert.deepStrictEqual(rowsOf(file, "SELECT alert_id, message_id FROM discord_message"), [
          { alert_id: "alr_00000000000000000000000001", message_id: "m1" },
        ]);
      }),
  );

  it.effect("lets every role that edits settings resize servers still, but Maintainer", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      const file = TestStore.databaseFile(directory);
      yield* builtThrough(directory, 32);
      const acme = "org_00000000000000000000000001";
      const ada = "per_00000000000000000000000001";
      const role = (id: string, permissions: ReadonlyArray<string>) =>
        `INSERT INTO role (id, organisation_id, name, permissions_json, created_at, updated_at)
           VALUES ('${id}', '${acme}', '${id}', '[${permissions.map((each) => `"${each}"`).join(",")}]',
             1, 1)`;
      withFile(file, (db) => {
        for (const statement of SEED) db.exec(statement);
        db.exec(role("rol_00000000000000000000000020", ["settings.read", "settings.write"]));
        db.exec(role("rol_00000000000000000000000021", ["settings.read"]));
        db.exec(`INSERT INTO token (id, person_id, name, secret_hash, created_at, expires_at)
          VALUES ('tok_00000000000000000000000009', '${ada}', 'ci', 'h', 1, NULL)`);
        db.exec(`INSERT INTO token_grant (token_id, scope, permission, created_at)
          VALUES ('tok_00000000000000000000000009', 'org:${acme}', 'settings.write', 1),
            ('tok_00000000000000000000000009', 'org:${acme}', 'files.read', 1),
            ('tok_00000000000000000000000009', 'node', 'console.exec', 1)`);
      });

      yield* TestStore.boot(TestStore.layer(directory))(Effect.void);

      const stored = (id: string) =>
        decodePermissions(
          rowsOf(file, `SELECT permissions_json FROM role WHERE id = '${id}'`)[0]?.[
            "permissions_json"
          ],
        );
      const editing = yield* stored("rol_00000000000000000000000020");
      assert.deepStrictEqual(editing, ["settings.read", "settings.write", "servers.resize"]);
      const reading = yield* stored("rol_00000000000000000000000021");
      assert.deepStrictEqual(reading, ["settings.read"]);
      // Each built-in role is stored as the code says it is: Maintainer without it.
      for (const builtIn of BuiltInRoles.ALL_ROLES) {
        const held = yield* stored(builtIn.id);
        assert.deepStrictEqual(held, [...builtIn.permissions], builtIn.name);
      }
      assert.deepStrictEqual(
        rowsOf(
          file,
          `SELECT scope, permission FROM token_grant
           WHERE token_id = 'tok_00000000000000000000000009' ORDER BY scope, permission`,
        ),
        [
          { scope: "node", permission: "console.exec" },
          { scope: "node", permission: "servers.resize" },
          { scope: `org:${acme}`, permission: "files.read" },
          { scope: `org:${acme}`, permission: "servers.resize" },
          { scope: `org:${acme}`, permission: "settings.write" },
        ],
      );
    }),
  );

  it.effect(
    "takes off the start order a server of another organisation that no live share gives",
    () =>
      Effect.gen(function* () {
        const directory = yield* TestStore.dataDir;
        const file = TestStore.databaseFile(directory);
        yield* builtThrough(directory, 33);
        const id = (prefix: string, n: number) => `${prefix}_${String(n).padStart(26, "0")}`;
        const [acme, beta] = [id("org", 1), id("org", 2)];
        const unit = (n: number, project: number) =>
          `INSERT INTO unit (id, project_id, name, kind, bridge_ip, limits_json, wanted_state,
             created_at, updated_at)
           VALUES ('${id("unt", n)}', '${id("prj", project)}', 'u${n}', 'game', '10.200.0.${n + 1}',
             '{}', 'stopped', 1, 1)`;
        const share = (n: number, shared: number, revoked: string) =>
          `INSERT INTO share (id, source_organisation_id, scope, receiving_organisation_id,
             created_at, revoked_at)
           VALUES ('${id("shr", n)}', '${acme}', 'unit:${id("unt", shared)}', '${beta}', 1,
             ${revoked})`;
        const after = (owner: number, dependency: number) =>
          `INSERT INTO unit_dependency (unit_id, starts_after_unit_id)
           VALUES ('${id("unt", owner)}', '${id("unt", dependency)}')`;
        withFile(file, (db) => {
          for (const [org, name] of [
            [acme, "acme"],
            [beta, "beta"],
          ]) {
            db.exec(`INSERT INTO organisation (id, name, created_at, updated_at)
              VALUES ('${org}', '${name}', 1, 1)`);
          }
          for (const [project, org] of [
            [1, acme],
            [2, beta],
          ] as const) {
            db.exec(`INSERT INTO project (id, organisation_id, name, subnet, created_at, updated_at)
              VALUES ('${id("prj", project)}', '${org}', 'p${project}', '10.20${project}.0.0/24',
                1, 1)`);
          }
          // Acme's 1 and 2, beta's 3 and 4: 1 is shared with beta, 2 was and is no more.
          for (const [n, project] of [
            [1, 1],
            [2, 1],
            [3, 2],
            [4, 2],
          ] as const) {
            db.exec(unit(n, project));
          }
          db.exec(share(1, 1, "NULL"));
          db.exec(share(2, 2, "5"));
          db.exec(after(3, 1));
          db.exec(after(4, 2));
          db.exec(after(2, 1));
        });

        yield* TestStore.boot(TestStore.layer(directory))(Effect.void);

        assert.deepStrictEqual(
          rowsOf(
            file,
            "SELECT unit_id, starts_after_unit_id FROM unit_dependency ORDER BY unit_id",
          ),
          [
            { unit_id: id("unt", 2), starts_after_unit_id: id("unt", 1) },
            { unit_id: id("unt", 3), starts_after_unit_id: id("unt", 1) },
          ],
          "a link within acme, and one a live share gives, stay",
        );
        assert.deepStrictEqual(
          rowsOf(file, "SELECT id, revision FROM unit ORDER BY id"),
          [
            { id: id("unt", 1), revision: 1 },
            { id: id("unt", 2), revision: 1 },
            { id: id("unt", 3), revision: 1 },
            { id: id("unt", 4), revision: 2 },
          ],
          "an edit made over the old start order is stale",
        );
      }),
  );
});
