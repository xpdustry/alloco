// fallow-ignore-file boundary-violation -- old rows are only proven by the services that read them.
import * as BunSqlite from "bun:sqlite";

import { Access, Ids } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { Authorizer } from "#access/Authorizer.ts";
import { Memberships } from "#access/Memberships.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import { Roles } from "#access/Roles.ts";
import * as TestAccess from "#access/TestAccess.ts";
import { Tokens } from "#access/Tokens.ts";
import * as HistoryQueries from "#ops/HistoryQueries.ts";

import * as Preflight from "./Preflight.ts";
import { LATEST_MIGRATION, UPGRADE_FLOOR } from "./Schema.ts";
import * as TestStore from "./TestStore.ts";

const FLOOR = UPGRADE_FLOOR.schema;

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
  spec(1, BUILT),
  spec(2, "nginx:1"),
  ["unit_source", { place: "current", image_ref: "nginx:1" }],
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
  ["history_entry", { id: ID("aud"), unit_id: ID("unt"), actor: "system", verb: "unit.deploy" }],
  ["pin", { project_id: ID("prj") }],
];

interface Column {
  readonly name: string;
  readonly type: string;
  readonly notnull: number;
  readonly dflt_value: string | null;
  readonly pk: number;
}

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
  if (
    db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'operation_transition'").get() !== null
  ) {
    insert(db, "operation_transition", { event: "Submitted", phase: "running" });
  }
  for (const n of [1, 2]) {
    db.exec(`UPDATE unit SET desired_spec_id = '${ID("spc", n)}' WHERE id = '${ID("unt", n)}'`);
  }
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
  it.effect("keeps a completed backup when restoring a snapshot taken during pruning", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      const file = TestStore.databaseFile(directory);
      yield* builtThrough(directory, 46);
      withFile(file, (db) => {
        seed(db);
        db.exec(
          "UPDATE backup SET state = 'done', size_bytes = 12, sha256 = 'abc', format = 'tar.zst'",
        );
        db.prepare(
          `UPDATE operation_step SET tag = 'lifecycle.backup.store',
             checkpoint_json = json_object('input', json_object('backupId', ?), 'state', json_object('phase', 'packed'))`,
        ).run(ID("bak"));
      });
      yield* TestStore.boot(TestStore.layer(directory))(Effect.void);
      withFile(file, (db) => {
        assert.deepStrictEqual(
          db
            .prepare(`SELECT checkpoint_json ->> '$.input.backupId', checkpoint_json ->> '$.state.phase'
                      FROM operation_step`)
            .values(),
          [[ID("bak"), "done"]],
        );
      });
    }),
  );

  it.effect("drops port forwarding from roles and tokens, and still reads its history", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      const file = TestStore.databaseFile(directory);
      yield* builtThrough(directory, 47);
      const [org, unit] = [Ids.OrgId.make(ID("org")), Ids.UnitId.make(ID("unt"))];
      const [mixed, only] = [Ids.RoleId.make(ID("rol", 100)), Ids.RoleId.make(ID("rol", 101))];
      const [both, alone] = [Ids.TokenId.make(ID("tok")), Ids.TokenId.make(ID("tok", 2))];
      const scope = Access.unitScope(unit);
      withFile(file, (db) => {
        seed(db);
        const role = (id: string, permissions_json: string) =>
          insert(db, "role", {
            id,
            organisation_id: org,
            name: id,
            permissions_json,
          });
        role(mixed, '["console.read","network.forward","members.read"]');
        role(only, '["network.forward"]');
        insert(db, "person", { id: ID("per", 2), username: "bob" });
        insert(db, "membership", {
          id: ID("mem", 2),
          person_id: ID("per", 2),
          role_id: only,
          scope,
        });
        insert(db, "token", { id: alone, secret_hash: "y" });
        const grant = (token_id: string, permission: string) =>
          insert(db, "token_grant", { token_id, scope, permission });
        db.exec("DELETE FROM token_grant");
        grant(both, "network.forward");
        grant(both, "console.read");
        grant(alone, "network.forward");
        db.prepare("UPDATE invite SET role_id = ?").run(mixed);
        db.prepare("UPDATE membership SET role_id = ? WHERE scope = 'node'").run(
          Access.NODE_ADMIN_ROLE_ID,
        );
        insert(db, "history_entry", {
          id: ID("aud", 2),
          at: 2,
          unit_id: unit,
          actor: "system",
          verb: "unit.forward",
          detail_json: '{"port":25565}',
        });
      });

      const services = TestAccess.zone(directory, () => Effect.void);
      yield* Effect.gen(function* () {
        const authorizer = yield* Authorizer;
        const memberships = yield* Memberships;
        const roles = yield* Roles;
        const tokens = yield* Tokens;
        const ada: Principal = { kind: "session", id: Ids.SessionId.make(ID("ses")) };

        const listed = yield* roles.list(ada, org);
        const held = new Map(listed.value.map(({ id, permissions }) => [id, permissions]));
        assert.deepStrictEqual(held.get(mixed), ["console.read", "members.read"]);
        assert.deepStrictEqual(held.get(only), []);
        for (const { id, permissions } of Access.BUILT_IN_ROLES) {
          if (held.has(id)) assert.deepStrictEqual(held.get(id), permissions);
        }
        const members = yield* memberships.list(ada, scope);
        const invites = yield* memberships.invites(ada, org);
        assert.isTrue(members.value.memberships.some(({ roleId }) => roleId === only));
        assert.isTrue(invites.value.some(({ roleId }) => roleId === mixed));

        const minted = yield* tokens.list(ada);
        assert.deepStrictEqual(
          Object.fromEntries(minted.value.map(({ id, grants }) => [id, grants])),
          { [both]: [{ scope, permission: "console.read" }], [alone]: [] },
        );
        const may = (id: Ids.TokenId) =>
          Effect.map(
            authorizer.evaluate({ kind: "token", id }, [
              { action: "power.read", targets: { unit } },
              { action: "console.read", targets: { unit } },
              { action: "network.read", targets: { scope } },
              { action: "unit.update", targets: { unit } },
            ]),
            ({ decisions }) => decisions.map(({ status }) => status),
          );
        const bothMay = yield* may(both);
        assert.deepStrictEqual(bothMay, ["allow", "allow", "allow", "deny"]);
        const aloneMay = yield* may(alone);
        assert.deepStrictEqual(aloneMay, ["deny", "deny", "deny", "deny"]);

        const entries = yield* HistoryQueries.list(ada, { scope, limit: 10 });
        assert.deepInclude(
          entries.value.items.map(({ verb, detail }) => ({ verb, detail })),
          { verb: "unit.forward", detail: { port: 25_565 } },
        );
      }).pipe(TestStore.boot(services));
    }),
  );

  it.effect("moves an interrupted rename to the upload so a new operation can recover it", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      const file = TestStore.databaseFile(directory);
      yield* builtThrough(directory, 45);
      withFile(file, (db) => {
        seed(db);
        db.prepare(
          `UPDATE operation_step SET tag = 'storage.files.upload',
             checkpoint_json = json_object('input', json_object('uploadId', ?), 'state', 'landing')`,
        ).run(ID("upl"));
      });
      yield* TestStore.boot(TestStore.layer(directory))(Effect.void);
      withFile(file, (db) => {
        assert.deepStrictEqual(db.prepare("SELECT landing, completed_at FROM upload").values(), [
          [1, null],
        ]);
        assert.deepStrictEqual(
          db
            .prepare(`SELECT json_extract(checkpoint_json, '$.input.uploadId'),
          json_extract(checkpoint_json, '$.state') FROM operation_step`)
            .values(),
          [[ID("upl"), null]],
        );
      });
    }),
  );

  it.effect("keeps the recovery decision when upgrading interrupted operations", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      const file = TestStore.databaseFile(directory);
      yield* builtThrough(directory, 44);
      withFile(file, (db) => {
        db.exec(`
          INSERT INTO operation (id, kind, actor, scope, created_at, state, abandon_requested_at, finished_at)
          VALUES
            ('op_1', 'test', 'system', 'node', 1, 'running', NULL, NULL),
            ('op_2', 'test', 'system', 'node', 1, 'needs_attention', NULL, NULL),
            ('op_3', 'test', 'system', 'node', 1, 'needs_attention', 2, NULL),
            ('op_4', 'test', 'system', 'node', 1, 'needs_attention', 2, NULL),
            ('op_5', 'test', 'system', 'node', 1, 'running', NULL, NULL),
            ('op_6', 'test', 'system', 'node', 1, 'needs_attention', 2, NULL),
            ('op_7', 'test', 'system', 'node', 1, 'failed', NULL, 3);
          INSERT INTO operation_step (operation_id, idx, tag, state)
          VALUES
            ('op_3', 0, 'copy', 'needs_attention'),
            ('op_4', 0, 'copy', 'cancelled'),
            ('op_5', 0, 'copy', 'failed'),
            ('op_6', 0, 'copy', 'cancelled'),
            ('op_6', 1, 'upload', 'failed'),
            ('op_7', 0, 'copy', 'failed');
        `);
      });

      yield* TestStore.boot(TestStore.layer(directory))(Effect.void);
      withFile(file, (db) => {
        const phases = db
          .prepare(`
          SELECT o.state, o.resolution, t.phase
          FROM operation o JOIN operation_transition t ON t.operation_id = o.id
          WHERE t.event = 'Migrated' ORDER BY o.id
        `)
          .values();
        assert.deepStrictEqual(phases, [
          ["running", null, "running"],
          ["needs_attention", null, "attention"],
          ["running", "abandoning", "abandoning"],
          ["needs_attention", "cancelled", "blocked"],
          ["running", "failed", "ending"],
          ["needs_attention", "failed", "blocked"],
          ["failed", null, "failed"],
        ]);
        assert.throws(() =>
          db.exec("UPDATE operation SET resolution = 'abandoning' WHERE id = 'op_2'"),
        );
        assert.throws(() =>
          db.exec("UPDATE operation SET resolution = 'failed' WHERE id = 'op_7'"),
        );
      });
    }),
  );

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
        const fresh = yield* TestStore.dataDir;
        yield* builtThrough(fresh, LATEST_MIGRATION);
        assert.strictEqual(ddlOf(file), ddlOf(TestStore.databaseFile(fresh)));
      }),
  );
});
