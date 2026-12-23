/**
 * The schema's way forward (see `Schema.ts`): a database any older migration set built, with data
 * in it, migrates to the current schema through the real boot path.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeSqlite from "node:sqlite";

import { BuiltInRoles } from "@alloco/contract/pure";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Preflight from "./Preflight.ts";
import { LATEST_MIGRATION } from "./Schema.ts";
import * as TestStore from "./TestStore.ts";

const HostnamesJson = Schema.fromJsonString(Schema.Array(Schema.String));
const encodeHostnames = Schema.encodeEffect(HostnamesJson);
const decodeHostnames = Schema.decodeUnknownEffect(HostnamesJson);

/** What a role holds, as it is stored. */
const decodePermissions = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

/** Migrations `1` to `last`. */
const through = (last: number) => Array.from({ length: last }, (_, index) => index + 1);

const { builtThrough } = TestStore;

/** A list of IDs as SQLite's JSON spells it, with no space. */
const listed = (ids: ReadonlyArray<string>) => `[${ids.map((id) => `"${id}"`).join(",")}]`;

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
  `INSERT INTO person (id, username, password_hash, created_at, updated_at)
   VALUES ('per_00000000000000000000000001', 'ada', 'hash', 1, 1)`,
  `INSERT INTO session (id, person_id, secret_hash, created_at, last_seen_at, expires_at)
   VALUES ('ses_00000000000000000000000001', 'per_00000000000000000000000001', 's', 1, 1, 2)`,
  `INSERT INTO organisation
     (id, name, budget_cpu_millis, budget_memory_bytes, budget_disk_bytes, created_at, updated_at)
   VALUES ('org_00000000000000000000000001', 'acme', 1000, 1048576, NULL, 1, 1)`,
];

/** Three `http` claims as migration 1 kept them: two verified, one still waiting. */
const DOMAINS = [
  `INSERT INTO project (id, organisation_id, name, subnet, created_at, updated_at)
   VALUES ('prj_00000000000000000000000001', 'org_00000000000000000000000001', 'web',
     '10.200.0.0/24', 1, 1)`,
  `INSERT INTO unit (id, project_id, name, kind, bridge_ip, limits_json, wanted_state, created_at,
     updated_at)
   VALUES ('unt_00000000000000000000000001', 'prj_00000000000000000000000001', 'web', 'app',
     '10.200.0.2', '{}', 'stopped', 1, 1)`,
  `INSERT INTO unit_port (id, unit_id, container_port, protocol, http, created_at)
   VALUES ('prt_00000000000000000000000001', 'unt_00000000000000000000000001', 8080, 'tcp', 1, 1)`,
  `INSERT INTO domain_claim (id, port_id, kind, hostname, verification_token, verified_at,
     acme_state, dns_lost_at, dns_lost_detail, created_at, updated_at)
   VALUES
     ('dom_00000000000000000000000001', 'prt_00000000000000000000000001', 'http',
       'proof-gone.example.com', '0123456789abcdef0123456789abcdef', 5, 'active', 7,
       'The verification TXT record is gone.', 1, 7),
     ('dom_00000000000000000000000002', 'prt_00000000000000000000000001', 'http',
       'moved.example.com', '1123456789abcdef0123456789abcdef', 6, 'active', 8,
       'DNS no longer points at this node.', 1, 8),
     ('dom_00000000000000000000000003', 'prt_00000000000000000000000001', 'http',
       'waiting.example.com', '2123456789abcdef0123456789abcdef', NULL, 'waiting_for_dns', NULL,
       NULL, 1, 1),
     ('dom_00000000000000000000000004', 'prt_00000000000000000000000001', 'http',
       'example.org', '3123456789abcdef0123456789abcdef', 9, 'active', NULL, NULL, 1, 9),
     ('dom_00000000000000000000000005', 'prt_00000000000000000000000001', 'http',
       '*.shop.example.co.uk', '4123456789abcdef0123456789abcdef', 10, 'active', NULL, NULL, 1, 10),
     ('dom_00000000000000000000000006', 'prt_00000000000000000000000001', 'http',
       '*.example.net', '5123456789abcdef0123456789abcdef', 11, 'active', NULL, NULL, 1, 11),
     ('dom_00000000000000000000000007', 'prt_00000000000000000000000001', 'http',
       'example.dev', '6123456789abcdef0123456789abcdef', NULL, 'waiting_for_dns', NULL, NULL, 1,
       1)`,
];

/** Migration 2 takes every row these tables held with them. */
const DROPPED_BY_2 = new Set(["approval_request", "session_allowance"]);

/** The rows migration 2 adds to every database: the node's built-in roles. */
const NODE_ROLES = 3;

/** The row migration 31 adds to every database: Maintainer. */
const MAINTAINER_ROLE = 1;

/**
 * Who could do what as migration 1 kept it: Ada a node admin and Owner of acme, Bob a Viewer
 * there, an invite Ada made to acme, Ada's token with a role on acme and on its project, a request
 * it once asked, the allowance it was answered with, and the operation and History entry that
 * named it.
 */
const PERMISSIONS_SEED = [
  `UPDATE person SET node_admin = 1 WHERE id = 'per_00000000000000000000000001'`,
  `INSERT INTO person (id, username, password_hash, node_admin, created_at, updated_at)
   VALUES ('per_00000000000000000000000002', 'bob', 'hash', 0, 1, 1)`,
  `INSERT INTO membership (id, person_id, role_id, scope, created_at)
   VALUES
     ('mem_00000000000000000000000001', 'per_00000000000000000000000001',
       'rol_00000000000000000000000001', 'org:org_00000000000000000000000001', 2),
     ('mem_00000000000000000000000002', 'per_00000000000000000000000002',
       'rol_00000000000000000000000003', 'org:org_00000000000000000000000001', 2)`,
  `INSERT INTO role (id, organisation_id, name, console_level, power_level, data_level,
     configuration_level, network_level, access_level, created_at, updated_at)
   VALUES ('rol_00000000000000000000000009', 'org_00000000000000000000000001', 'ops', 'read',
     'write', 'read', 'read', 'read', 'none', 1, 1)`,
  `INSERT INTO invite (id, organisation_id, role_id, scope, code_hash, created_by_person_id,
     created_at, expires_at, used_at, used_by_person_id, withdrawn_at)
   VALUES
     ('inv_00000000000000000000000001', 'org_00000000000000000000000001',
       'rol_00000000000000000000000003', 'org:org_00000000000000000000000001', 'used',
       'per_00000000000000000000000001', 2, 9, 2, 'per_00000000000000000000000002', NULL),
     ('inv_00000000000000000000000002', 'org_00000000000000000000000001',
       'rol_00000000000000000000000009', 'project:prj_00000000000000000000000001', 'pending',
       'per_00000000000000000000000001', 3, 9, NULL, NULL, NULL)`,
  `INSERT INTO token (id, person_id, name, secret_hash, created_at, expires_at)
   VALUES ('tok_00000000000000000000000001', 'per_00000000000000000000000001', 'agent', 't', 3, 9)`,
  `INSERT INTO token_grant (token_id, scope, role_id, created_at)
   VALUES
     ('tok_00000000000000000000000001', 'org:org_00000000000000000000000001',
       'rol_00000000000000000000000009', 4),
     ('tok_00000000000000000000000001', 'project:prj_00000000000000000000000001',
       'rol_00000000000000000000000003', 4)`,
  `INSERT INTO approval_request (id, token_id, person_id, action, payload_digest, targets_json,
     named_versions, state, allowed_for, created_at, expires_at, decided_at)
   VALUES ('req_00000000000000000000000001', 'tok_00000000000000000000000001',
     'per_00000000000000000000000001', 'power.restart', 'digest', '{}', 'pins', 'allowed',
     'session', 5, 6, 5)`,
  `INSERT INTO session_allowance (id, request_id, token_id, person_id, action, targets_json,
     created_at, expires_at)
   VALUES ('als_00000000000000000000000001', 'req_00000000000000000000000001',
     'tok_00000000000000000000000001', 'per_00000000000000000000000001', 'power.restart', '{}',
     5, 6)`,
  `INSERT INTO operation (id, kind, actor, request_id, state, scope, input_json, created_at,
     finished_at)
   VALUES ('op_00000000000000000000000001', 'unit.restart',
     'token:tok_00000000000000000000000001', 'req_00000000000000000000000001', 'done',
     'unit:unt_00000000000000000000000001', '{"input":{}}', 5, 6)`,
  `INSERT INTO history_entry (id, at, organisation_id, project_id, unit_id, actor, verb,
     operation_id, request_id)
   VALUES ('aud_00000000000000000000000001', 5, 'org_00000000000000000000000001',
     'prj_00000000000000000000000001', 'unt_00000000000000000000000001',
     'token:tok_00000000000000000000000001', 'unit.restart', 'op_00000000000000000000000001',
     'req_00000000000000000000000001')`,
];

const rowsOf = (file: string, query: string) =>
  withFile(file, (db) =>
    db
      .prepare(query)
      .all()
      .map((row) => ({ ...row })),
  );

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
          if (id < 2 && DROPPED_BY_2.has(table)) {
            assert.notProperty(after, table, `${table} is gone`);
            continue;
          }
          // Migration 9 carries its rows over into domain_approval.
          if (table === "domain_verification_override") {
            assert.notProperty(after, table, `${table} is gone`);
            continue;
          }
          const added =
            table === "role" ? (id < 2 ? NODE_ROLES : 0) + (id < 31 ? MAINTAINER_ROLE : 0) : 0;
          assert.strictEqual(after[table], Number(count) + added, `rows of ${table}`);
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

  it.effect(
    "keeps the domains migration 1 verified, records the zones they proved, and drops only their proof-gone warnings",
    () =>
      Effect.gen(function* () {
        const directory = yield* TestStore.dataDir;
        const file = TestStore.databaseFile(directory);
        yield* builtThrough(directory, 1);
        withFile(file, (db) => {
          for (const statement of [...SEED, ...DOMAINS]) db.exec(statement);
        });

        yield* TestStore.boot(TestStore.layer(directory))(Effect.void);

        const claims = withFile(file, (db) =>
          db
            .prepare(
              `SELECT hostname, acme_state, verified_at, verification_method, verification_zone,
               verification_by, dns_lost_detail, last_check_json
             FROM domain_claim ORDER BY id LIMIT 3`,
            )
            .all()
            .map((row) => ({ ...row })),
        );
        const kept = { verification_zone: null, verification_by: null, last_check_json: null };
        assert.deepStrictEqual(claims, [
          {
            hostname: "proof-gone.example.com",
            acme_state: "active",
            verified_at: 5,
            verification_method: "txt",
            dns_lost_detail: null,
            ...kept,
          },
          {
            hostname: "moved.example.com",
            acme_state: "active",
            verified_at: 6,
            verification_method: "txt",
            dns_lost_detail: "DNS no longer points at this node.",
            ...kept,
          },
          {
            hostname: "waiting.example.com",
            acme_state: "waiting_for_dns",
            verified_at: null,
            verification_method: null,
            dns_lost_detail: null,
            ...kept,
          },
        ]);
        const zones = withFile(file, (db) =>
          db
            .prepare("SELECT zone, organisation_id, verified_at FROM domain_zone ORDER BY zone")
            .all()
            .map((row) => ({ ...row })),
        );
        const organisation_id = "org_00000000000000000000000001";
        assert.deepStrictEqual(
          zones,
          [
            { zone: "example.net", organisation_id, verified_at: 11 },
            { zone: "example.org", organisation_id, verified_at: 9 },
          ],
          "a claim verified at a zone's apex proved the zone; one beneath it, or unverified, did not",
        );
        const violations = withFile(file, (db) => db.prepare("PRAGMA foreign_key_check").all());
        assert.deepStrictEqual(violations, []);
      }),
  );

  it.effect("carries an integration over with nothing yet said of its zone", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      const file = TestStore.databaseFile(directory);
      yield* builtThrough(directory, 4);
      withFile(file, (db) => {
        for (const statement of SEED) db.exec(statement);
        db.exec(
          `INSERT INTO integration (id, organisation_id, name, kind, address, created_at, updated_at)
           VALUES ('int_00000000000000000000000001', 'org_00000000000000000000000001', 'dns',
             'cloudflare', 'example.com', 3, 3)`,
        );
      });

      yield* TestStore.boot(TestStore.layer(directory))(Effect.void);

      assert.deepStrictEqual(
        rowsOf(file, "SELECT id, address, revision, zone_status, zone_status_at FROM integration"),
        [
          {
            id: "int_00000000000000000000000001",
            address: "example.com",
            revision: 1,
            zone_status: null,
            zone_status_at: null,
          },
        ],
      );
    }),
  );

  it.effect(
    "drops first_claim_wins and exemptions, keeping verified claims and approving listed names",
    () =>
      Effect.gen(function* () {
        const directory = yield* TestStore.dataDir;
        const file = TestStore.databaseFile(directory);
        yield* builtThrough(directory, 5);
        const claims = `SELECT id, verified_at, acme_state, verification_method FROM domain_claim
          ORDER BY id`;
        withFile(file, (db) => {
          for (const statement of [...SEED, ...DOMAINS]) db.exec(statement);
          db.exec(
            `INSERT INTO organisation
               (id, name, budget_cpu_millis, budget_memory_bytes, budget_disk_bytes, created_at,
                 updated_at)
             VALUES ('org_00000000000000000000000002', 'globex', 1000, 1048576, NULL, 1, 1),
               ('org_00000000000000000000000003', 'initech', 1000, 1048576, NULL, 1, 1)`,
          );
          db.exec(
            `UPDATE domain_claim SET verification_method = 'first_claim'
             WHERE id = 'dom_00000000000000000000000004'`,
          );
          db.exec(
            `UPDATE installation SET settings_json = json_set(settings_json, '$.domains',
               json('{"domainVerification":"first_claim_wins","dnsResolvers":["9.9.9.9"]}'))`,
          );
          db.exec(
            `INSERT INTO domain_verification_override
               (organisation_id, exempt, hostnames_json, revision, updated_at)
             VALUES ('org_00000000000000000000000001', 'listed', '["example.org","shop.example.co.uk"]', 2, 5),
               ('org_00000000000000000000000002', 'all', '[]', 1, 6),
               ('org_00000000000000000000000003', 'none', '[]', 3, 7)`,
          );
        });
        const before = rowsOf(file, claims);

        yield* TestStore.boot(TestStore.layer(directory))(Effect.void);

        assert.deepStrictEqual(rowsOf(file, claims), before, "every claim stays as it was");
        assert.deepStrictEqual(rowsOf(file, "SELECT settings_json FROM installation"), [
          { settings_json: '{"domains":{"dnsResolvers":["9.9.9.9"]}}' },
        ]);
        assert.deepStrictEqual(
          rowsOf(
            file,
            "SELECT organisation_id, hostnames_json, revision, updated_at FROM domain_approval ORDER BY organisation_id",
          ),
          [
            {
              organisation_id: "org_00000000000000000000000001",
              hostnames_json:
                '["*.example.org","*.shop.example.co.uk","example.org","shop.example.co.uk"]',
              revision: 3,
              updated_at: 5,
            },
            {
              organisation_id: "org_00000000000000000000000002",
              hostnames_json: "[]",
              revision: 2,
              updated_at: 6,
            },
            {
              organisation_id: "org_00000000000000000000000003",
              hostnames_json: "[]",
              revision: 4,
              updated_at: 7,
            },
          ],
          "listed names approve themselves and every name beneath; a whole-organisation exemption approves nothing",
        );
        assert.deepStrictEqual(
          rowsOf(
            file,
            "SELECT name FROM sqlite_schema WHERE name = 'domain_verification_override'",
          ),
          [],
        );
      }),
  );

  it.effect(
    "marks as built-in only a recipe still holding the one shipped YAML it was seeded with",
    () =>
      Effect.gen(function* () {
        const directory = yield* TestStore.dataDir;
        const file = TestStore.databaseFile(directory);
        yield* builtThrough(directory, 12);
        const paper = "sha256:850bfb6f636f2c976d0b69d64b3c1b2e99b26d798492ca5abb8b49e15f518aa6";
        const mindustry = "sha256:9a73b643a249fd2b42e5ebef994ca7eb0f55123790bd48973cc87de2df95e0c9";
        const recipe = (n: number, slug: string, deleted: number | null) =>
          `INSERT INTO recipe (id, slug, name, created_at, updated_at, deleted_at)
         VALUES ('rcp_0000000000000000000000000${n}', '${slug}', '${slug}', 1, 1, ${deleted ?? "NULL"})`;
        const revision = (n: number, recipe: number, number: number, hash: string) =>
          `INSERT INTO recipe_revision (id, recipe_id, number, yaml, hash, created_at)
         VALUES ('rcv_0000000000000000000000000${n}', 'rcp_0000000000000000000000000${recipe}',
           ${number}, 'slug: x', '${hash}', 1)`;
        withFile(file, (db) => {
          for (const statement of [
            // Seeded and never edited.
            recipe(1, "paper", null),
            revision(1, 1, 1, paper),
            // Seeded, then edited.
            recipe(2, "mindustry", null),
            revision(2, 2, 1, mindustry),
            revision(3, 2, 2, "sha256:edited"),
            // Seeded, then deleted.
            recipe(3, "paper", 2),
            revision(4, 3, 1, paper),
            // Another recipe holding a shipped YAML under its own slug.
            recipe(4, "velocity", null),
            revision(5, 4, 1, paper),
          ]) {
            db.exec(statement);
          }
        });

        yield* TestStore.boot(TestStore.layer(directory))(Effect.void);

        assert.deepStrictEqual(rowsOf(file, "SELECT slug, builtin_hash FROM recipe ORDER BY id"), [
          { slug: "paper", builtin_hash: paper },
          { slug: "mindustry", builtin_hash: null },
          { slug: "paper", builtin_hash: null },
          { slug: "velocity", builtin_hash: null },
        ]);
      }),
  );

  it.effect("keeps migrated approvals within 64 entries of at most 253 characters", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      const file = TestStore.databaseFile(directory);
      yield* builtThrough(directory, 5);
      const names = Array.from(
        { length: 40 },
        (_, at) => `n${String(at).padStart(2, "0")}.example.org`,
      );
      const long = `${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(57)}.org`;
      assert.strictEqual(long.length, 253);
      const listed = yield* encodeHostnames([long, ...names]);
      withFile(file, (db) => {
        for (const statement of SEED) db.exec(statement);
        db.prepare(
          `INSERT INTO domain_verification_override
             (organisation_id, exempt, hostnames_json, revision, updated_at)
           VALUES ('org_00000000000000000000000001', 'listed', ?, 1, 5)`,
        ).run(listed);
      });

      yield* TestStore.boot(TestStore.layer(directory))(Effect.void);

      const [row] = rowsOf(file, "SELECT hostnames_json FROM domain_approval");
      const approved = yield* decodeHostnames(row?.["hostnames_json"]);
      const wildcards = names.slice(0, 23).map((name) => `*.${name}`);
      assert.deepStrictEqual(approved, [...wildcards, ...names, long].toSorted());
    }),
  );
  it.effect(
    "carries a direct claim over holding nothing, beside the claims that share its name",
    () =>
      Effect.gen(function* () {
        const directory = yield* TestStore.dataDir;
        const file = TestStore.databaseFile(directory);
        yield* builtThrough(directory, 4);
        const claim = (id: number, port: number, kind: string, columns: string, values: string) =>
          `INSERT INTO domain_claim (id, port_id, kind, hostname, created_at, updated_at, ${columns})
         VALUES ('dom_0000000000000000000000000${id}', 'prt_0000000000000000000000000${port}',
           '${kind}', 'play.example.com', 1, 1, ${values})`;
        const direct = claim(
          8,
          2,
          "direct",
          "dns_integration_id, dns_provision, dns_state",
          "'int_00000000000000000000000001', 1, 'synced'",
        );
        const http = claim(
          9,
          1,
          "http",
          "verification_token, acme_state",
          "'7123456789abcdef0123456789abcdef', 'waiting_for_dns'",
        );
        withFile(file, (db) => {
          for (const statement of [...SEED, ...DOMAINS]) db.exec(statement);
          db.exec(
            `INSERT INTO integration (id, organisation_id, name, kind, address, created_at, updated_at)
           VALUES ('int_00000000000000000000000001', 'org_00000000000000000000000001', 'dns',
             'cloudflare', 'example.com', 3, 3)`,
          );
          db.exec(
            `INSERT INTO unit_port (id, unit_id, container_port, protocol, http, created_at)
           VALUES ('prt_00000000000000000000000002', 'unt_00000000000000000000000001', 25565,
             'tcp', 0, 1)`,
          );
          db.exec(direct);
          assert.throws(() => db.exec(http), /shares its hostname/u, "as migration 1 had it");
        });

        yield* TestStore.boot(TestStore.layer(directory))(Effect.void);

        assert.deepStrictEqual(
          rowsOf(file, "SELECT id, dns_state, held_at FROM domain_claim WHERE kind = 'direct'"),
          [{ id: "dom_00000000000000000000000008", dns_state: "synced", held_at: null }],
          "nothing says its zone was ever active",
        );
        const held = "UPDATE domain_claim SET held_at = 2 WHERE kind = 'direct'";
        withFile(file, (db) => {
          db.exec(http);
          db.exec(
            "UPDATE domain_claim SET verified_at = 2, acme_state = 'active' WHERE id LIKE '%9'",
          );
          assert.throws(() => db.exec(held), /UNIQUE/u, "one claim holds a hostname");
          assert.throws(
            () => db.exec("UPDATE domain_claim SET held_at = 2 WHERE id LIKE '%9'"),
            /CHECK/u,
            "only a direct claim is held by its zone",
          );
        });
      }),
  );

  it.effect("keeps each chosen primary domain, and lets a direct one be chosen too", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      const file = TestStore.databaseFile(directory);
      yield* builtThrough(directory, 25);
      const choose =
        "UPDATE domain_claim SET primary_at = 20 WHERE id = 'dom_00000000000000000000000008'";
      withFile(file, (db) => {
        for (const statement of [...SEED, ...DOMAINS]) db.exec(statement);
        db.exec(
          `INSERT INTO integration (id, organisation_id, name, kind, address, created_at, updated_at)
           VALUES ('int_00000000000000000000000001', 'org_00000000000000000000000001', 'dns',
             'cloudflare', 'example.com', 3, 3)`,
        );
        db.exec(
          `INSERT INTO unit_port (id, unit_id, container_port, protocol, http, created_at)
           VALUES ('prt_00000000000000000000000002', 'unt_00000000000000000000000001', 25565,
             'tcp', 0, 1)`,
        );
        db.exec(
          `INSERT INTO domain_claim (id, port_id, kind, hostname, dns_integration_id,
             dns_provision, dns_state, created_at, updated_at)
           VALUES ('dom_00000000000000000000000008', 'prt_00000000000000000000000002', 'direct',
             'play.example.com', 'int_00000000000000000000000001', 1, 'synced', 1, 1)`,
        );
        db.exec(
          "UPDATE domain_claim SET primary_at = 12 WHERE id = 'dom_00000000000000000000000002'",
        );
        assert.throws(() => db.exec(choose), /CHECK/u, "as migration 19 had it");
      });
      // Every column but the one rebuilt, which goes last.
      const others = (row: Record<string, unknown>) => {
        const { primary_at: _, ...rest } = row;
        return rest;
      };
      const all = "SELECT * FROM domain_claim ORDER BY id";
      const revision = "SELECT gateway_revision FROM installation";
      const before = { claims: rowsOf(file, all), revision: rowsOf(file, revision) };

      yield* TestStore.boot(TestStore.layer(directory))(Effect.void);

      const claims = rowsOf(file, all);
      assert.deepStrictEqual(claims.map(others), before.claims.map(others));
      assert.deepStrictEqual(
        claims.map((row) => row["primary_at"]),
        [null, 12, null, null, null, null, null, null],
      );
      assert.deepStrictEqual(rowsOf(file, revision), before.revision, "no route moved");
      withFile(file, (db) => db.exec(choose));
      assert.deepStrictEqual(rowsOf(file, "SELECT id FROM domain_claim WHERE primary_at = 20"), [
        { id: "dom_00000000000000000000000008" },
      ]);
    }),
  );

  it.effect("orders History as its long IDs did, then as entries are written", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      const file = TestStore.databaseFile(directory);
      yield* builtThrough(directory, 12);
      const entry = (id: string, at: number) =>
        `INSERT INTO history_entry (id, at, actor, verb) VALUES ('${id}', ${at}, 'system', 'x')`;
      withFile(file, (db) => {
        for (const statement of [
          entry("aud_00000000000000000000000003", 5),
          entry("aud_00000000000000000000000002", 5),
          entry("aud_00000000000000000000000001", 9),
        ]) {
          db.exec(statement);
        }
      });

      yield* TestStore.boot(TestStore.layer(directory))(Effect.void);

      withFile(file, (db) => {
        // A short ID from a scrambled counter, written last in the same millisecond.
        db.exec(entry("aud_0k7m4t", 5));
        assert.deepStrictEqual(
          db
            .prepare("SELECT id FROM history_entry ORDER BY at, seq")
            .all()
            .map((row) => row["id"]),
          [
            "aud_00000000000000000000000002",
            "aud_00000000000000000000000003",
            "aud_0k7m4t",
            "aud_00000000000000000000000001",
          ],
        );
        assert.throws(
          () => db.exec(`UPDATE history_entry SET verb = 'y'`),
          /history_entry rows are immutable/u,
        );
        assert.throws(() => db.exec(entry("aud_0k7m4t", 6)), /UNIQUE/u);
      });
    }),
  );

  it.effect("rebuilds backups for transfers, keeping every row, its order, format and pin", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      const file = TestStore.databaseFile(directory);
      yield* builtThrough(directory, 5);
      const project = "prj_00000000000000000000000001";
      const volume = "vol_00000000000000000000000001";
      const backup = (id: number, kind: string, destination: string, key: string) =>
        `INSERT INTO backup (id, project_id, volume_id, volume_name, destination_json, kind,
           object_key, state, size_bytes, sha256, created_at, finished_at)
         VALUES ('bak_0000000000000000000000000${id}', '${project}', '${volume}', 'world',
           '${destination}', '${kind}', '${key}', 'done', 10, 'aa', ${id}, ${id})`;
      withFile(file, (db) => {
        for (const statement of [...SEED, ...DOMAINS]) db.exec(statement);
        db.exec(`INSERT INTO integration (id, organisation_id, name, kind, address, access_key_id,
            created_at, updated_at)
          VALUES ('int_00000000000000000000000001', 'org_00000000000000000000000001', 'bucket',
            's3', 'https://s3.example.com/b', 'key', 1, 1)`);
        db.exec(`INSERT INTO volume (id, project_id, name, cap_bytes, created_at, updated_at)
          VALUES ('${volume}', '${project}', 'world', 1024, 1, 1)`);
        db.exec(backup(1, "manual", '{"kind":"local"}', `${volume}/old.tar`));
        db.exec(backup(2, "safety", '{"kind":"local"}', `${volume}/b2.tar.zst`));
        db.exec(
          backup(
            3,
            "scheduled",
            '{"kind":"s3","integrationId":"int_00000000000000000000000001"}',
            `${volume}/b3.tar.zst`,
          ),
        );
        db.exec(
          `UPDATE volume SET restore_safety_id = 'bak_00000000000000000000000002' WHERE id = '${volume}'`,
        );
      });
      const before = rowsOf(file, "SELECT id, seq FROM backup ORDER BY id");

      yield* TestStore.boot(TestStore.layer(directory))(Effect.void);

      assert.deepStrictEqual(rowsOf(file, "SELECT id, seq FROM backup ORDER BY id"), before);
      assert.deepStrictEqual(
        rowsOf(
          file,
          "SELECT id, kind, format, destination_integration_id AS integration FROM backup ORDER BY id",
        ),
        [
          {
            id: "bak_00000000000000000000000001",
            kind: "manual",
            format: "tar",
            integration: null,
          },
          {
            id: "bak_00000000000000000000000002",
            kind: "safety",
            format: "tar.zst",
            integration: null,
          },
          {
            id: "bak_00000000000000000000000003",
            kind: "scheduled",
            format: "tar.zst",
            integration: "int_00000000000000000000000001",
          },
        ],
      );
      assert.deepStrictEqual(rowsOf(file, "SELECT restore_safety_id AS pin FROM volume"), [
        { pin: "bak_00000000000000000000000002" },
      ]);
      withFile(file, (db) => {
        assert.deepStrictEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
        const upload = (id: number) =>
          db.exec(`INSERT INTO backup (id, project_id, volume_id, volume_name, destination_json,
              kind, object_key, state, size_bytes, uploaded_by, created_at, expires_at)
            VALUES ('bak_0000000000000000000000000${id}', '${project}', '${volume}', 'world',
              '{"kind":"local"}', 'uploaded', '${volume}/bak_${id}.upload', 'running', 9,
              'person:per_00000000000000000000000001', 9, 99)`);
        upload(4);
        assert.throws(() => upload(5), /UNIQUE/u, "one upload arrives into a volume at a time");
        assert.throws(
          () =>
            db.exec(`INSERT INTO backup (id, project_id, volume_id, volume_name, destination_json,
                kind, object_key, state, created_at, expires_at)
              VALUES ('bak_00000000000000000000000006', '${project}', '${volume}', 'world',
                '{"kind":"s3","integrationId":"int_00000000000000000000000001"}', 'export', 'k',
                'running', 9, 99)`),
          /CHECK/u,
          "an export stays on the node",
        );
        assert.throws(
          () =>
            db.exec(`INSERT INTO backup (id, project_id, volume_id, volume_name, destination_json,
                kind, object_key, state, created_at, expires_at)
              VALUES ('bak_00000000000000000000000007', '${project}', '${volume}', 'world',
                '{"kind":"local"}', 'manual', 'k', 'running', 9, 99)`),
          /CHECK/u,
          "a manual backup never expires",
        );
        assert.throws(
          () =>
            db.exec(
              `UPDATE volume SET restore_safety_id = 'bak_00000000000000000000000004' WHERE id = '${volume}'`,
            ),
          /only a safety backup is pinned/u,
        );
        assert.throws(
          () => db.exec(`UPDATE volume SET deleted_at = 9 WHERE id = '${volume}'`),
          /the volume still has backups/u,
          "0001's triggers came back",
        );
      });
    }),
  );

  it.effect(
    "makes every node admin a Node Admin on the node, keeps every other right, and drops approvals",
    () =>
      Effect.gen(function* () {
        const directory = yield* TestStore.dataDir;
        const file = TestStore.databaseFile(directory);
        yield* builtThrough(directory, 1);
        withFile(file, (db) => {
          for (const statement of [...SEED, ...DOMAINS, ...PERMISSIONS_SEED]) db.exec(statement);
        });
        const tokens =
          "SELECT id, person_id, name, secret_hash, created_at, expires_at, revoked_at FROM token";
        const operations = `SELECT id, kind, actor, state, scope, input_json, created_at, finished_at
          FROM operation`;
        const history = `SELECT id, at, organisation_id, project_id, unit_id, actor, verb,
          operation_id FROM history_entry`;
        const invites = `SELECT id, organisation_id, role_id, scope, code_hash,
          created_by_person_id, created_at, expires_at, used_at, used_by_person_id, withdrawn_at
          FROM invite ORDER BY id`;
        const before = [tokens, operations, history, invites].map((query) => rowsOf(file, query));

        yield* TestStore.boot(TestStore.layer(directory))(Effect.void);

        const ada = "per_00000000000000000000000001";
        const bob = "per_00000000000000000000000002";
        const acme = "org:org_00000000000000000000000001";
        assert.deepStrictEqual(
          rowsOf(
            file,
            "SELECT person_id, role_id, scope FROM membership ORDER BY person_id, scope",
          ),
          [
            { person_id: ada, role_id: "rol_00000000000000000000000005", scope: "node" },
            { person_id: ada, role_id: "rol_00000000000000000000000001", scope: acme },
            { person_id: bob, role_id: "rol_00000000000000000000000003", scope: acme },
          ],
          "the node admin holds Node Admin on the node beside what she held; nobody else does",
        );
        assert.deepStrictEqual(
          rowsOf(
            file,
            "SELECT token_id, scope, role_id, permission, created_at FROM token_grant ORDER BY scope",
          ),
          [
            {
              token_id: "tok_00000000000000000000000001",
              scope: acme,
              role_id: "rol_00000000000000000000000009",
              permission: null,
              created_at: 4,
            },
            {
              token_id: "tok_00000000000000000000000001",
              scope: "project:prj_00000000000000000000000001",
              role_id: "rol_00000000000000000000000003",
              permission: null,
              created_at: 4,
            },
          ],
          "every role a token held, it holds",
        );
        assert.deepStrictEqual(
          [tokens, operations, history, invites].map((query) => rowsOf(file, query)),
          before,
          "tokens, operations, History and invites stay as they were",
        );
        const columns = (table: string) =>
          rowsOf(file, `SELECT name FROM pragma_table_info('${table}')`).map((row) => row["name"]);
        assert.notInclude(columns("operation"), "request_id");
        assert.notInclude(columns("history_entry"), "request_id");
        assert.notInclude(columns("person"), "node_admin");
        assert.deepStrictEqual(
          rowsOf(
            file,
            `SELECT name FROM sqlite_schema
             WHERE name IN ('approval_request', 'session_allowance', 'operation_request')`,
          ),
          [],
        );
        assert.deepStrictEqual<unknown>(
          rowsOf(file, `SELECT id, organisation_id, name, permissions_json FROM role ORDER BY id`),
          [
            ...[...BuiltInRoles.ALL_ROLES]
              .sort((one, other) => one.id.localeCompare(other.id))
              .map((role) => ({ ...role, organisation: null })),
            {
              id: `rol_${"0".repeat(24)}09`,
              name: "ops",
              organisation: "org_00000000000000000000000001",
              permissions: [
                "console.read",
                "power.control",
                "power.update",
                "files.read",
                "settings.read",
              ],
            },
          ].map((role) => ({
            id: role.id,
            organisation_id: role.organisation,
            name: role.name,
            permissions_json: listed(role.permissions),
          })),
          "every role holds, by name, what its levels held: migration 29 turned them",
        );
        const violations = withFile(file, (db) => db.prepare("PRAGMA foreign_key_check").all());
        assert.deepStrictEqual(violations, []);

        withFile(file, (db) => {
          db.exec(
            `INSERT INTO token_grant (token_id, scope, permission, created_at)
             VALUES ('tok_00000000000000000000000001', 'node', 'node.settings', 7),
               ('tok_00000000000000000000000001', '${acme}', 'power.control', 7)`,
          );
          db.exec(
            `INSERT INTO membership (id, person_id, role_id, scope, created_at)
             VALUES ('mem_00000000000000000000000003', '${bob}', 'rol_00000000000000000000000007',
               'node', 7)`,
          );
          const invite = (id: number, org: string, scope: string, hash: string) =>
            db.exec(
              `INSERT INTO invite (id, organisation_id, role_id, scope, code_hash,
                 created_by_person_id, created_at, expires_at)
               VALUES ('inv_0000000000000000000000000${id}', ${org},
                 'rol_00000000000000000000000005', '${scope}', '${hash}', '${ada}', 7, 9)`,
            );
          invite(3, "NULL", "node", "node");
          assert.throws(
            () => invite(4, "NULL", acme, "nowhere"),
            /CHECK/u,
            "an invite into an organisation names it",
          );
          assert.throws(
            () => invite(5, "'org_00000000000000000000000001'", "node", "somewhere"),
            /CHECK/u,
            "an invite to the node is in no organisation",
          );
          assert.throws(
            () => invite(6, "NULL", "node", "node"),
            /UNIQUE/u,
            "no two open invites share a code",
          );
          assert.throws(
            () =>
              db.exec(
                `INSERT INTO token_grant (token_id, scope, permission, created_at)
                 VALUES ('tok_00000000000000000000000001', '${acme}', 'node.read', 7)`,
              ),
            /CHECK/u,
            "the node's own rights are held on the node alone",
          );
          assert.throws(
            () =>
              db.exec(
                `INSERT INTO role (id, organisation_id, name, permissions_json, created_at,
                   updated_at)
                 VALUES ('rol_00000000000000000000000010', 'org_00000000000000000000000001',
                   'climber', '["node.read"]', 7, 7)`,
              ),
            /CHECK/u,
            "an organisation's role holds nothing on the node",
          );
        });
      }),
  );

  it.effect("keeps which tokens follow their owner, and lets one of them never expire", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      const file = TestStore.databaseFile(directory);
      yield* builtThrough(directory, 20);
      const ada = "per_00000000000000000000000001";
      const token = (id: number, expiresAt: string, follows: number) =>
        `INSERT INTO token (id, person_id, name, secret_hash, created_at, expires_at,
             follows_owner)
           VALUES ('tok_0000000000000000000000000${id}', '${ada}', 't${id}', 'h${id}', 1,
             ${expiresAt}, ${follows})`;
      withFile(file, (db) => {
        for (const statement of SEED) db.exec(statement);
        db.exec(token(1, "9", 1));
        db.exec(token(2, "NULL", 0));
        assert.throws(() => db.exec(token(3, "NULL", 1)), /CHECK/u);
      });

      yield* TestStore.boot(TestStore.layer(directory))(Effect.void);

      withFile(file, (db) => {
        db.exec(token(3, "NULL", 1));
        assert.throws(() => db.exec(token(4, "9", 2)), /CHECK/u, "following is yes or no");
      });
      assert.deepStrictEqual(
        rowsOf(file, "SELECT name, expires_at, follows_owner FROM token ORDER BY id"),
        [
          { name: "t1", expires_at: 9, follows_owner: 1 },
          { name: "t2", expires_at: null, follows_owner: 0 },
          { name: "t3", expires_at: null, follows_owner: 1 },
        ],
      );
    }),
  );

  it.effect("dates each token's last use by the latest thing it was asked to do", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      const file = TestStore.databaseFile(directory);
      yield* builtThrough(directory, 26);
      const id = (kind: string, index: number) => `${kind}_${String(index).padStart(26, "0")}`;
      const op = id("op", 1);
      /** A token, when it was revoked and expired, what is filed under it, and its last use. */
      const tokens: ReadonlyArray<{
        readonly name: string;
        readonly ends?: readonly [revoked: number | null, expired: number | null];
        readonly history?: ReadonlyArray<
          readonly [at: number, verb: string, operation?: string | null, detail?: string]
        >;
        readonly operationAt?: number;
        readonly lastUsed: number | null;
      }> = [
        {
          name: "history",
          history: [
            [20, "unit.exec"],
            [10, "unit.exec"],
          ],
          operationAt: 15,
          lastUsed: 20,
        },
        { name: "operation", history: [[10, "unit.exec"]], operationAt: 30, lastUsed: 30 },
        { name: "unused", lastUsed: null },
        {
          name: "what an operation filed later",
          history: [
            [10, "unit.update", op],
            [50, "unit.stop", op],
          ],
          lastUsed: 10,
        },
        {
          name: "recovered another's operation",
          history: [
            [10, "unit.exec"],
            [60, "operation.recovered", op],
          ],
          lastUsed: 60,
        },
        {
          name: "shares a slow delete ended",
          history: [
            [10, "unit.delete", op],
            [50, "access.share.revoked", null, '{"because":"server_deleted"}'],
          ],
          lastUsed: 10,
        },
        {
          name: "revoked itself",
          ends: [20, null],
          history: [
            [20, "access.token.revoked"],
            [30, "unit.exec"],
          ],
          lastUsed: 20,
        },
        {
          name: "expired",
          ends: [null, 20],
          history: [
            [10, "unit.exec"],
            [30, "unit.exec"],
          ],
          lastUsed: 10,
        },
      ];
      withFile(file, (db) => {
        db.exec(
          `INSERT INTO person (id, username, password_hash, created_at, updated_at)
           VALUES ('${id("per", 1)}', 'ada', 'x', 1, 1)`,
        );
        const token = db.prepare(
          `INSERT INTO token (id, person_id, name, secret_hash, created_at, revoked_at, expires_at)
           VALUES (?, '${id("per", 1)}', ?, ?, 1, ?, ?)`,
        );
        const entry = db.prepare(
          `INSERT INTO history_entry (id, at, actor, verb, operation_id, detail_json)
           VALUES (?, ?, ?, ?, ?, ?)`,
        );
        const operation = db.prepare(
          `INSERT INTO operation (id, kind, actor, state, scope, created_at, finished_at)
           VALUES (?, 'x', ?, 'done', 'node', ?, 99)`,
        );
        let entries = 0;
        entry.run(id("aud", ++entries), 90, `person:${id("per", 1)}`, "unit.exec", null, "{}");
        for (const [index, { name, ends, history, operationAt }] of tokens.entries()) {
          const actor = `token:${id("tok", index + 1)}`;
          token.run(id("tok", index + 1), name, name, ends?.[0] ?? null, ends?.[1] ?? null);
          for (const [at, verb, under, detail] of history ?? []) {
            entry.run(id("aud", ++entries), at, actor, verb, under ?? null, detail ?? "{}");
          }
          if (operationAt !== undefined) operation.run(id("op", index + 10), actor, operationAt);
        }
      });

      yield* TestStore.boot(TestStore.layer(directory))(Effect.void);

      assert.deepStrictEqual(
        rowsOf(file, "SELECT name, last_used_at FROM token ORDER BY id"),
        tokens.map(({ name, lastUsed }) => ({ name, last_used_at: lastUsed })),
      );
    }),
  );

  it.effect("makes every managed file and key a template that still writes what it did", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      const file = TestStore.databaseFile(directory);
      yield* builtThrough(directory, 24);
      /** What was saved, whether it was a template, and what is saved now. */
      const contents: ReadonlyArray<readonly [string, 0 | 1, string]> = [
        ["plain \\ text }}", 0, "plain \\ text }}"],
        ["{{NAME}} and {{{{", 0, "\\{{NAME}} and \\{{\\{{"],
        ["{{{", 0, "\\{{{"],
        ["C:\\{{NAME}} \\\\{{", 0, "C:\\\\\\{{NAME}} \\\\\\\\\\{{"],
        ["motd={{ MOTD }} \\n", 1, "motd={{ MOTD }} \\n"],
        ["{{{{MOTD}} {{{{{{MOTD}}", 1, "\\{{MOTD}} \\{{{{MOTD}}"],
        ["C:\\{{MOTD}}\\{{{{x", 1, "C:\\\\{{MOTD}}\\\\\\{{x"],
        // Refused before, and still: what precedes it is rewritten, the rest is left alone.
        ["{{{{ {{a.b}} {{{{", 1, "\\{{ {{a.b}} {{{{"],
        ["\\{{open", 1, "\\\\{{open"],
      ];
      const id = (index: number) => `mfl_${String(index + 1).padStart(26, "0")}`;
      withFile(file, (db) => {
        for (const statement of [...SEED, ...DOMAINS]) db.exec(statement);
        const insert = db.prepare(
          `INSERT INTO managed_file (id, unit_id, target, kind, templated, content, created_at,
             updated_at)
           VALUES (?, 'unt_00000000000000000000000001', ?, 'text', ?, ?, 1, 1)`,
        );
        for (const [index, [content, templated]] of contents.entries()) {
          insert.run(id(index), `/srv/${index}`, templated, content);
        }
        db.prepare(
          `INSERT INTO key_patch (unit_id, target, format, entries_json, created_at, updated_at)
           VALUES ('unt_00000000000000000000000001', ?, 'yaml', ?, 1, 1)`,
        ).run(
          "/data/a.yml",
          String.raw`[{"key":"a","value":"{{{{X}} \\{{MOTD}}"},{"key":"b","value":7},{"key":"c","value":"\\d"}]`,
        );
        db.prepare(
          `INSERT INTO key_patch (unit_id, target, format, entries_json, created_at, updated_at)
           VALUES ('unt_00000000000000000000000001', ?, 'yaml', ?, 1, 1)`,
        ).run("/data/b.yml", '[{"key":"a","value":"{{MOTD}}"}]');
      });

      yield* TestStore.boot(TestStore.layer(directory))(Effect.void);

      assert.deepStrictEqual(
        rowsOf(file, "SELECT content, revision FROM managed_file ORDER BY id"),
        contents.map(([before, , content]) => ({ content, revision: before === content ? 1 : 2 })),
        "a file whose text changed moves its revision on",
      );
      assert.deepStrictEqual(
        rowsOf(file, "SELECT entries_json, revision FROM key_patch ORDER BY target"),
        [
          {
            entries_json: String.raw`[{"key":"a","value":"\\{{X}} \\\\{{MOTD}}"},{"key":"b","value":7},{"key":"c","value":"\\d"}]`,
            revision: 2,
          },
          { entries_json: '[{"key":"a","value":"{{MOTD}}"}]', revision: 1 },
        ],
      );
      assert.notInclude(ddlOf(file), "templated");
    }),
  );

  it.effect(
    "appends saved recipes rewritten for it, keeping every revision as it was written",
    () =>
      Effect.gen(function* () {
        const directory = yield* TestStore.dataDir;
        const file = TestStore.databaseFile(directory);
        yield* builtThrough(directory, 24);
        const recipes: ReadonlyArray<readonly [string, string]> = [
          [
            `# Kept
managedFiles:
  - target: /a # kept
    content: |
      {{NAME}} \\{{NAME}} {{{{
    templated: true
    executable: true
  - templated: true
    target: /b
    content: "{{NAME}}"
  - { target: /c, content: '{{{{', templated: true }
  - { target: /d, templated: false, content: "\\\\{{NAME}}\\t" }
  - target: /e
    content: >-
      {{NAME}}
keyPatches:
  - target: /f
    format: yaml
    entries:
      - { key: a, value: "{{{{x" }
      - { key: b, value: 1 }
`,
            `# Kept
managedFiles:
  - target: /a # kept
    content: |
      {{NAME}} \\\\{{NAME}} \\{{
    executable: true
  - target: /b
    content: "{{NAME}}"
  - { target: /c, content: '\\{{' }
  - { target: /d, content: "\\\\\\\\\\\\{{NAME}}\\t" }
  - target: /e
    content: >-
      \\{{NAME}}
keyPatches:
  - target: /f
    format: yaml
    entries:
      - { key: a, value: "\\\\{{x" }
      - { key: b, value: 1 }
`,
          ],
          // One text, a template in one file and literal in the other: no splice can say both.
          [
            `managedFiles:
  - target: /a
    content: &text "{{NAME}}"
    templated: true
  - target: /b
    content: *text
`,
            `managedFiles:
  - target: /a
    content: "{{NAME}}"
  - target: /b
    content: \\{{NAME}}
`,
          ],
          ["# Nothing to change\nslug: x\n", "# Nothing to change\nslug: x\n"],
          ["managedFiles: [\n", "managedFiles: [\n"],
        ];
        const hashOf = (yaml: string) =>
          `sha256:${NodeCrypto.createHash("sha256").update(yaml).digest("hex")}`;
        const number = (index: number) => String(index + 1).padStart(26, "0");
        const before = "SELECT id, yaml, hash FROM recipe_revision WHERE number = 1 ORDER BY id";
        withFile(file, (db) => {
          for (const [index, [yaml]] of recipes.entries()) {
            db.prepare(
              `INSERT INTO recipe (id, slug, name, builtin_hash, revision, created_at, updated_at)
             VALUES (?, ?, 'r', ?, 5, 1, 1)`,
            ).run(`rcp_${number(index)}`, `r${index}`, hashOf(yaml));
            db.prepare(
              `INSERT INTO recipe_revision (id, recipe_id, number, yaml, hash, created_at)
             VALUES (?, ?, 1, ?, ?, 1)`,
            ).run(`rcv_${number(index)}`, `rcp_${number(index)}`, yaml, hashOf(yaml));
          }
        });
        const written = rowsOf(file, before);

        yield* TestStore.boot(TestStore.layer(directory))(Effect.void);

        assert.deepStrictEqual(rowsOf(file, before), written);
        assert.deepStrictEqual(
          rowsOf(
            file,
            `SELECT r.revision, r.builtin_hash, v.number, v.yaml, v.hash, w.yaml AS rewrite,
             w.hash AS rewrite_hash
           FROM recipe r
           JOIN recipe_revision v ON v.recipe_id = r.id
             AND v.number = (SELECT max(number) FROM recipe_revision WHERE recipe_id = r.id)
           LEFT JOIN recipe_revision f ON f.recipe_id = r.id AND f.number = 1
           LEFT JOIN recipe_revision_rewrite w ON w.revision_id = f.id
           ORDER BY r.id`,
          ),
          recipes.map(([old, yaml]) => {
            const changed = old !== yaml;
            const hash = hashOf(yaml);
            return {
              revision: changed ? 6 : 5,
              builtin_hash: hash,
              number: changed ? 2 : 1,
              yaml,
              hash,
              rewrite: changed ? yaml : null,
              rewrite_hash: changed ? hash : null,
            };
          }),
        );
        withFile(file, (db) => {
          assert.throws(() => db.exec("UPDATE recipe_revision SET yaml = ''"), /immutable/u);
        });
      }),
  );

  it.effect("never makes an edited built-in recipe one alloco updates", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      const file = TestStore.databaseFile(directory);
      yield* builtThrough(directory, 24);
      const hashOf = (yaml: string) =>
        `sha256:${NodeCrypto.createHash("sha256").update(yaml).digest("hex")}`;
      const now = "managedFiles:\n  - target: /a\n    content: x\n";
      const flagged = `${now}    templated: true\n`;
      const commented = `${now}    templated: true # mine\n`;
      /** Each recipe's shipped YAML, then every revision it has, and when it was deleted. */
      const recipes: ReadonlyArray<readonly [string, ReadonlyArray<string>, number | null]> = [
        // The rewrite takes the comment out, and leaves what the shipped one is rewritten to.
        [flagged, [flagged, commented], null],
        // The rewrite leaves the shipped YAML itself.
        [now, [now, flagged], null],
        [flagged, [flagged], 2],
      ];
      withFile(file, (db) => {
        let revisions = 0;
        for (const [index, [shipped, saved, deleted]] of recipes.entries()) {
          const recipe = `rcp_0000000000000000000000000${index}`;
          db.prepare(
            `INSERT INTO recipe (id, slug, name, builtin_hash, created_at, updated_at, deleted_at)
             VALUES (?, ?, 'r', ?, 1, 1, ?)`,
          ).run(recipe, `r${index}`, hashOf(shipped), deleted);
          for (const [at, yaml] of saved.entries()) {
            db.prepare(
              `INSERT INTO recipe_revision (id, recipe_id, number, yaml, hash, created_at)
               VALUES (?, ?, ?, ?, ?, 1)`,
            ).run(
              `rcv_0000000000000000000000000${revisions++}`,
              recipe,
              at + 1,
              yaml,
              hashOf(yaml),
            );
          }
        }
      });

      yield* TestStore.boot(TestStore.layer(directory))(Effect.void);

      const edited = `${now}# Edited on this node: alloco leaves this recipe as it is.\n`;
      assert.deepStrictEqual(
        rowsOf(
          file,
          `SELECT r.slug, v.number, coalesce(w.yaml, v.yaml) AS yaml, r.builtin_hash FROM recipe r
           JOIN recipe_revision v ON v.recipe_id = r.id
           LEFT JOIN recipe_revision_rewrite w ON w.revision_id = v.id
           ORDER BY r.slug, v.number`,
        ),
        [
          { slug: "r0", number: 1, yaml: now, builtin_hash: hashOf(flagged) },
          { slug: "r0", number: 2, yaml: now, builtin_hash: hashOf(flagged) },
          { slug: "r0", number: 3, yaml: now, builtin_hash: hashOf(flagged) },
          { slug: "r1", number: 1, yaml: now, builtin_hash: hashOf(now) },
          { slug: "r1", number: 2, yaml: edited, builtin_hash: hashOf(now) },
          { slug: "r1", number: 3, yaml: edited, builtin_hash: hashOf(now) },
          // A deleted recipe's servers still read their revision; it gets no new one.
          { slug: "r2", number: 1, yaml: now, builtin_hash: hashOf(flagged) },
        ],
      );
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
