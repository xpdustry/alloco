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

const ID = (prefix: string, n = 1) => `${prefix}_${String(n).padStart(26, "0")}`;
const BUILT = `alloco.local/build:${ID("bld")}`;
type Given = Readonly<Record<string, string | number>>;

/** What a column that must be set refers to, unless a row says otherwise. */
const REFERS: Given = {
  person_id: ID("per"),
  created_by_person_id: ID("per"),
  organisation_id: ID("org"),
  source_organisation_id: ID("org"),
  receiving_organisation_id: ID("org", 2),
  project_id: ID("prj"),
  recipe_id: ID("rcp"),
  revision_id: ID("rcv"),
  unit_id: ID("unt"),
  starts_after_unit_id: ID("unt", 2),
  port_id: ID("prt"),
  claim_id: ID("dom"),
  domain_id: ID("dom"),
  integration_id: ID("int"),
  volume_id: ID("vol"),
  operation_id: ID("op"),
  build_id: ID("bld"),
  owner_id: ID("bld"),
  role_id: "rol_00000000000000000000000001",
  token_id: ID("tok"),
  alert_id: ID("alr"),
};

const spec = (n: number, image: string): readonly [string, Given] => [
  "effective_spec",
  {
    id: ID("spc", n),
    unit_id: ID("unt", n),
    image_ref: image,
    image_digest: "sha256:x",
    spec_json: "{}",
    created_at: n + 4,
  },
];

/** A row in every table, as a node in use has: a migration can fail on rows alone. */
const ROWS: ReadonlyArray<readonly [table: string, given: Given]> = [
  ["bootstrap_token", { singleton: 1 }],
  ["person", { id: ID("per"), username: "ada" }],
  ["session", { id: ID("ses") }],
  ["organisation", { id: ID("org"), name: "acme" }],
  ["organisation", { id: ID("org", 2), name: "other" }],
  ["port_range", { id: ID("rng"), from_port: 1000, to_port: 2000 }],
  ["token", { id: ID("tok") }],
  ["token_grant", { scope: "node", permission: "node.read" }],
  ["membership", { id: ID("mem"), scope: "node" }],
  ["invite", { id: ID("inv"), scope: `org:${ID("org")}`, organisation_id: ID("org") }],
  ["share", { id: ID("shr"), scope: `org:${ID("org")}` }],
  ["project", { id: ID("prj") }],
  ["recipe", { id: ID("rcp") }],
  ["recipe_revision", { id: ID("rcv") }],
  ["recipe_revision_rewrite", {}],
  ["secret_version", { id: ID("scv"), scope: "node" }],
  ["integration", { id: ID("int"), kind: "git" }],
  ["build", { id: ID("bld"), repository: "https://host/app", ref: "main" }],
  ["build_arg", { value: "fast" }],
  ["build_quota", { quota_project_id: 1_073_741_824 }],
  ...[1, 2, 3].map((n): readonly [string, Given] => [
    "unit",
    {
      id: ID("unt", n),
      name: `s${n}`,
      bridge_ip: `10.0.0.${n}`,
      kind: "app",
      wanted_state: "stopped",
    },
  ]),
  // One server on a build, one on a registry image, and one without an image yet.
  spec(1, BUILT),
  spec(2, "nginx:1"),
  ["unit_dependency", {}],
  ["unit_port", { id: ID("prt"), protocol: "tcp", http: 1 }],
  ["port_claim", { protocol: "tcp" }],
  [
    "domain_claim",
    {
      id: ID("dom"),
      kind: "http",
      verification_token: "0".repeat(32),
      acme_state: "waiting_for_dns",
    },
  ],
  ["domain_route", { path: "/api/*" }],
  ["domain_zone", {}],
  ["domain_approval", {}],
  ["dns_record", { id: ID("dnr"), type: "A" }],
  ["gateway_fence", { kind: "address" }],
  ["backup_policy", { id: ID("bpl") }],
  ["volume", { id: ID("vol") }],
  ["volume_allocation", { id: ID("val") }],
  ["backup", { id: ID("bak"), kind: "manual", state: "failed" }],
  ["mount", {}],
  ["managed_file", { id: ID("mfl"), kind: "text", content: "x" }],
  ["key_patch", { target: "other" }],
  ["file_redaction", {}],
  ["upload", { id: ID("upl") }],
  ["variable", { id: ID("var"), unit_id: ID("unt"), kind: "value", value: "x" }],
  ["run", { id: ID("run"), engine_started_at: "1" }],
  ["stop_intent", {}],
  ["metric_rollup", {}],
  ["operation", { id: ID("op"), state: "running", scope: "node" }],
  ["operation_step", { state: "running" }],
  ["operation_lock", { resource_key: "node:builds" }],
  ["health_finding", { id: "disk" }],
  ["alert", { id: ID("alr"), severity: "warning", scope: "node" }],
  ["discord_message", { sent_state: "open" }],
  ["history_entry", { id: ID("aud"), unit_id: ID("unt"), verb: "unit.redeploy" }],
  ["pin", { project_id: ID("prj") }],
];

interface Column {
  readonly name: string;
  readonly type: string;
  readonly notnull: number;
  readonly dflt_value: string | null;
  readonly pk: number;
}

/** Inserts `given`, and something valid in each other column that must be set. */
const insert = (db: BunSqlite.Database, table: string, given: Given) => {
  const row: Record<string, string | number | Uint8Array> = { ...given };
  for (const column of db.prepare<Column, []>(`PRAGMA table_info("${table}")`).all()) {
    const { name, type } = column;
    const isRowId = column.pk > 0 && column.notnull === 0 && type === "INTEGER";
    if (name in row || column.dflt_value !== null || isRowId) continue;
    if (column.notnull === 0 && column.pk === 0) continue;
    row[name] =
      REFERS[name] ??
      (type === "BLOB"
        ? new Uint8Array(1)
        : type === "INTEGER"
          ? 1
          : name.endsWith("_json")
            ? "{}"
            : "x");
  }
  const names = Object.keys(row);
  db.prepare(
    `INSERT INTO "${table}" (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`,
  ).run(...Object.values(row));
};

const seed = (db: BunSqlite.Database) => {
  db.exec("PRAGMA foreign_keys = ON");
  for (const [table, given] of ROWS) insert(db, table, given);
  for (const n of [1, 2]) {
    db.exec(`UPDATE unit SET desired_spec_id = '${ID("spc", n)}' WHERE id = '${ID("unt", n)}'`);
  }
  const has = db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'unit_source'").get();
  if (has !== null) insert(db, "unit_source", { place: "current", image_ref: "nginx:1" });
};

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
        withFile(file, seed);
        const before = rowCounts(file);
        const empty = Object.keys(before).filter((table) => before[table] === 0);
        assert.deepStrictEqual(empty, [], "give each table a row above");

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

  it.effect.each([
    { run: "ready", blocked: false },
    { run: "unready", blocked: true },
    { run: "ten minutes unready", blocked: true },
    { run: "over ten minutes unready", blocked: false },
    { run: "still running unready", blocked: false },
    { run: "reader", blocked: true },
    { run: "pruned", blocked: true },
    { run: "live", blocked: false },
    { run: "unfinished", blocked: true },
    { run: "no pin", blocked: false },
  ])("migrates a restore with $run", ({ run, blocked }) =>
    Effect.gen(function* () {
      const pin = run !== "no pin";
      const directory = yield* TestStore.dataDir;
      const file = TestStore.databaseFile(directory);
      yield* builtThrough(directory, 40);
      withFile(file, (db) => {
        seed(db);
        db.exec(`
          UPDATE backup SET kind = 'safety', state = 'done', created_at = 100,
            size_bytes = 12, sha256 = 'abc', format = 'tar.zst';
          UPDATE operation SET kind = 'volume.restore', volume_id = '${ID("vol")}';
          UPDATE operation_step SET tag = 'lifecycle.backup.store', state = 'done',
            checkpoint_json = '{"input":{"kind":"safety","backupId":"${ID("bak")}"}}';
        `);
        if (run !== "unfinished")
          db.exec(
            "UPDATE operation SET state='cancelled', finished_at=150; DELETE FROM operation_lock",
          );
        if (pin) db.exec("UPDATE volume SET restore_safety_id = (SELECT id FROM backup)");
        db.exec("UPDATE run SET started_at = 200, ready_at = 201, exited_at = 300");
        if (run === "unready") db.exec("UPDATE run SET ready_at = NULL");
        if (run === "ten minutes unready")
          db.exec("UPDATE run SET ready_at = NULL, exited_at = started_at + 600000");
        if (run === "over ten minutes unready")
          db.exec("UPDATE run SET ready_at = NULL, exited_at = started_at + 600001");
        if (run === "still running unready")
          db.exec(
            "UPDATE run SET ready_at = NULL, started_at = unixepoch() * 1000 - 601000, exited_at = NULL",
          );
        if (run === "reader") db.exec("UPDATE mount SET read_only = 1");
        if (run === "pruned" || run === "live") db.exec("DELETE FROM run");
        if (run === "live")
          db.exec("UPDATE unit SET wanted_state = 'running', observed_state = 'running'");
      });
      yield* TestStore.boot(TestStore.layer(directory))(Effect.void);
      const rows = withFile(file, (db) =>
        db
          .prepare(
            "SELECT restore_safety_id, interrupted_write IS NOT NULL, (SELECT kind FROM backup) FROM volume",
          )
          .values(),
      );
      assert.deepStrictEqual(rows, [
        [blocked ? ID("bak") : null, Number(blocked), pin && !blocked ? "manual" : "safety"],
      ]);
    }),
  );

  it.effect("keeps findings and names readable by the API", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      const file = TestStore.databaseFile(directory);
      yield* builtThrough(directory, 41);
      withFile(file, (db) => {
        seed(db);
        db.exec(`
          UPDATE health_finding SET check_json = '{"fix":"Choose a policy."}';
          UPDATE volume SET name = 'a' || char(10) || 'b';
          UPDATE unit SET name = 'a' || char(8 + rowid) || 'b';
          UPDATE recipe SET share_groups_json = '[{"name":"mods\\nshare","gid":2000}]';
        `);
      });
      yield* TestStore.boot(TestStore.layer(directory))(Effect.void);
      const rows = withFile(file, (db) =>
        db
          .prepare("SELECT check_json ->> '$.fix', (SELECT name FROM volume) FROM health_finding")
          .values(),
      );
      assert.deepStrictEqual(rows, [['[{"text":"Choose a policy."}]', "a\ufffdb"]]);
      const units = withFile(file, (db) =>
        db.prepare("SELECT name FROM unit ORDER BY name").values(),
      );
      assert.deepStrictEqual(units.slice(0, 2), [["a\ufffdb"], ["a\ufffdb 2"]]);
      const groups = withFile(file, (db) =>
        db.prepare("SELECT DISTINCT share_groups_json ->> '$[0].name' FROM recipe").values(),
      );
      assert.deepStrictEqual(groups, [["mods\ufffdshare"]]);
    }),
  );

  it.effect("gives each server the source of the build it runs, and history the new verb", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      const file = TestStore.databaseFile(directory);
      yield* builtThrough(directory, 37);
      withFile(file, seed);
      yield* TestStore.boot(TestStore.layer(directory))(Effect.void);
      const rows = withFile(file, (db) =>
        db
          .prepare(
            "SELECT unit_id, place, image_ref, deployed_at, build_id, ref FROM unit_source ORDER BY unit_id",
          )
          .values(),
      );
      assert.deepStrictEqual(rows, [
        [ID("unt", 1), "current", BUILT, 5, BUILT.slice(BUILT.indexOf("bld_")), "main"],
        [ID("unt", 2), "current", "nginx:1", 6, null, null],
      ]);
      const verbs = withFile(file, (db) => db.prepare("SELECT verb FROM history_entry").values());
      assert.deepStrictEqual(verbs, [["unit.deploy"]]);
    }),
  );
});
