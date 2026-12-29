import * as NodeUtil from "node:util";

import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { CommitCoordinator } from "./Commit.ts";
import { ReadDb } from "./ReadDb.ts";
import { ReadSql } from "./ReadSql.ts";
import * as Rows from "./Rows.ts";
import * as TestStore from "./TestStore.ts";
import { WriteSql } from "./WriteSql.ts";

const VERIFICATION = "0".repeat(32);
const HASH = "f".repeat(64);

const unit = (id: string, project: string, ip: string) => `
  INSERT INTO unit (id, project_id, name, kind, bridge_ip, limits_json, wanted_state, created_at, updated_at)
  VALUES ('unt_${id}', 'prj_${project}', '${id}', 'app', '${ip}', '{}', 'stopped', 0, 0)`;
const project = (id: string, subnet: string) => `
  INSERT INTO project (id, organisation_id, name, subnet, created_at, updated_at)
  VALUES ('prj_${id}', 'org_a', '${id}', '${subnet}', 0, 0)`;
const volume = (id: string, owner: string) => `
  INSERT INTO volume (id, project_id, name, cap_bytes, created_at, updated_at)
  VALUES ('vol_${id}', 'prj_${owner}', '${id}', 0, 0, 0)`;
const port = (id: string, container: number, http: 0 | 1) => `
  INSERT INTO unit_port (id, unit_id, container_port, protocol, http, created_at)
  VALUES ('prt_${id}', 'unt_web', ${container}, 'tcp', ${http}, 0)`;
const domain = (id: string, on: string) => `
  INSERT INTO domain_claim (id, port_id, kind, hostname, verification_token, acme_state,
    dns_integration_id, created_at, updated_at)
  VALUES ('dom_${id}', 'prt_${on}', 'http', '${id}.example', '${VERIFICATION}', 'waiting_for_dns',
    'int_dns', 0, 0)`;
const route = (claim: string, on: string) => `
  INSERT INTO domain_route (claim_id, path, port_id, strip_prefix)
  VALUES ('dom_${claim}', '/api/*', 'prt_${on}', 0)`;
const range = (id: string, from: number, to: number) => `
  INSERT INTO port_range (id, organisation_id, from_port, to_port, created_at)
  VALUES ('rng_${id}', 'org_a', ${from}, ${to}, 0)`;
const file = (id: string, target: string) => `
  INSERT INTO managed_file (id, unit_id, target, kind, content, created_at, updated_at)
  VALUES ('mfl_${id}', 'unt_web', '${target}', 'text', '', 0, 0)`;
const patch = (target: string) => `
  INSERT INTO key_patch (unit_id, target, format, entries_json, created_at, updated_at)
  VALUES ('unt_web', '${target}', 'yaml', '{}', 0, 0)`;
const backup = (id: string, on: string, kind: string, state: string) => `
  INSERT INTO backup (id, project_id, volume_id, volume_name, destination_json, kind, object_key,
    state, size_bytes, sha256, format, created_at)
  VALUES ('bak_${id}', 'prj_games', 'vol_${on}', '${on}', '{"kind":"local"}', '${kind}',
    '${id}', '${state}', 1, '${HASH}', 'tar.zst', 0)`;
const restore = (id: string, source: string) => `
  INSERT INTO operation (id, kind, actor, state, scope, source_backup_id, created_at)
  VALUES ('op_${id}', 'volume.restore', 'system', 'running', 'node', 'bak_${source}', 0)`;

const SCENE = [
  "INSERT INTO organisation (id, name, created_at, updated_at) VALUES ('org_a', 'a', 0, 0)",
  project("games", "10.0.0.0/24"),
  project("sites", "10.0.1.0/24"),
  unit("web", "games", "10.0.0.2"),
  volume("world", "games"),
  volume("backed", "games"),
  volume("foreign", "sites"),
  "INSERT INTO mount (unit_id, volume_id, target) VALUES ('unt_web', 'vol_world', '/world')",
  `INSERT INTO secret_version (id, scope, key_name, envelope, digest, created_at)
    VALUES ('scv_a', 'node', 'a', x'00', '', 0), ('scv_b', 'node', 'b', x'00', '', 0)`,
  `INSERT INTO integration (id, organisation_id, name, kind, address, credential_secret_version_id,
      created_at, updated_at)
    VALUES ('int_dns', 'org_a', 'dns', 'cloudflare', 'old', 'scv_a', 0, 0)`,
  port("named", 80, 1),
  port("routed", 81, 1),
  port("raw", 82, 0),
  port("free", 83, 1),
  domain("shop", "named"),
  route("shop", "routed"),
  range("ours", 20_000, 20_099),
  range("next", 21_000, 21_099),
  "INSERT INTO port_claim (host_port, protocol, port_id, created_at) VALUES (20001, 'tcp', 'prt_raw', 0)",
  file("ops", "/ops.json"),
  patch("/config.yml"),
  "INSERT INTO recipe (id, slug, name, created_at, updated_at) VALUES ('rcp_a', 'a', 'a', 0, 0)",
  `INSERT INTO recipe_revision (id, recipe_id, number, yaml, hash, created_at)
    VALUES ('rcv_a', 'rcp_a', 1, '', '', 0)`,
  "INSERT INTO recipe_revision_rewrite (revision_id, yaml, hash) VALUES ('rcv_a', '', '')",
  `INSERT INTO effective_spec (id, unit_id, image_ref, image_digest, spec_json, hash, created_at)
    VALUES ('spc_a', 'unt_web', 'a', '${HASH}', '{}', '', 0)`,
  "INSERT INTO history_entry (id, at, actor, verb) VALUES ('aud_a', 0, 'system', 'booted')",
  backup("copying", "backed", "manual", "running"),
  backup("whole", "backed", "manual", "done"),
  restore("first", "whole"),
];

/** For each trigger that refuses a write: one that only it refuses, and what it says. */
const REFUSED: Readonly<Record<string, readonly [write: string, says: string]>> = {
  backup_pinned: [
    "UPDATE backup SET state = 'deleting' WHERE id = 'bak_whole'",
    "a restore still reads this backup",
  ],
  backup_restore_source: [restore("second", "copying"), "only a finished backup is restored"],
  domain_claim_fixed: [
    "UPDATE domain_claim SET hostname = 'other.example'",
    "a domain keeps its kind and hostname",
  ],
  domain_claim_insert_kind: [domain("blog", "raw"), "kind must match its port"],
  domain_claim_move_kind: [
    "UPDATE domain_claim SET port_id = 'prt_raw'",
    "kind must match its port",
  ],
  domain_claim_redirect_routes: [
    "UPDATE domain_claim SET redirect_to = 'https://b.example', redirect_status = 301, redirect_preserve_path = 0",
    "a redirecting domain routes no paths",
  ],
  domain_route_immutable: ["UPDATE domain_route SET strip_prefix = 1", "rows are immutable"],
  domain_route_insert_kind: [
    route("shop", "raw").replace("/api/", "/raw/"),
    "a path route joins a proxied http domain to an http port",
  ],
  effective_spec_immutable: ["UPDATE effective_spec SET hash = 'b'", "rows are immutable"],
  history_entry_immutable: ["UPDATE history_entry SET verb = 'edited'", "rows are immutable"],
  key_patch_not_managed_file: [patch("/ops.json"), "target is already a managed file"],
  key_patch_not_managed_file_update: [
    "UPDATE key_patch SET target = '/ops.json'",
    "target is already a managed file",
  ],
  managed_file_not_key_patch: [file("config", "/config.yml"), "target is already a key patch"],
  managed_file_not_key_patch_update: [
    "UPDATE managed_file SET target = '/config.yml'",
    "target is already a key patch",
  ],
  mount_same_project: [
    "INSERT INTO mount (unit_id, volume_id, target) VALUES ('unt_web', 'vol_foreign', '/foreign')",
    "a unit mounts only its own project's volumes",
  ],
  mount_same_project_update: [
    "UPDATE mount SET volume_id = 'vol_foreign'",
    "a unit mounts only its own project's volumes",
  ],
  port_range_no_overlap: [range("over", 20_099, 20_100), "port range overlaps an active range"],
  port_range_no_overlap_update: [
    "UPDATE port_range SET from_port = 20099 WHERE id = 'rng_next'",
    "port range overlaps an active range",
  ],
  port_range_release_in_use: [
    "UPDATE port_range SET released_at = 1 WHERE id = 'rng_ours'",
    "port range still publishes claimed ports",
  ],
  recipe_revision_immutable: ["UPDATE recipe_revision SET hash = 'b'", "rows are immutable"],
  recipe_revision_rewrite_immutable: [
    "UPDATE recipe_revision_rewrite SET hash = 'b'",
    "rows are immutable",
  ],
  secret_version_immutable: ["UPDATE secret_version SET digest = 'b'", "rows are immutable"],
  unit_port_http_fixed: [
    "UPDATE unit_port SET http = 0 WHERE id = 'prt_named'",
    "a port with domains keeps its http flag",
  ],
  unit_port_http_fixed_routes: [
    "UPDATE unit_port SET http = 0 WHERE id = 'prt_routed'",
    "a port with path routes keeps its http flag",
  ],
  volume_keep_backups: [
    "UPDATE volume SET deleted_at = 1 WHERE id = 'vol_backed'",
    "the volume still has backups",
  ],
  volume_safety_kind: [
    "UPDATE volume SET restore_safety_id = 'bak_whole' WHERE id = 'vol_backed'",
    "only a safety backup is pinned",
  ],
};

/** What the gateway serves changes with each of these, in this order. */
const SERVED = [
  domain("blog", "free"),
  "UPDATE domain_claim SET acme_state = 'active', verified_at = 1 WHERE id = 'dom_blog'",
  "UPDATE domain_claim SET redirect_to = 'https://b.example', redirect_status = 301, redirect_preserve_path = 0 WHERE id = 'dom_blog'",
  "UPDATE integration SET address = 'new'",
  "UPDATE integration SET credential_secret_version_id = 'scv_b'",
  "DELETE FROM domain_claim WHERE id = 'dom_blog'",
  route("shop", "free").replace("/api/", "/free/"),
  "DELETE FROM domain_route WHERE port_id = 'prt_free'",
];

const run = (statement: string) => TestStore.write(WriteSql.use((sql) => sql.unsafe(statement)));

const revision = ReadDb.use((readDb) =>
  readDb.read(
    ReadSql.use((sql) => sql`SELECT gateway_revision AS count FROM installation`).pipe(Rows.count),
  ),
);

const alert = (id: string, scope: string, subject: string) => `
  INSERT INTO alert (id, kind, severity, scope, subject, summary, detail_json, raised_at, last_raised_at)
  VALUES ('alr_${id}', '${id}', 'warning', '${scope}', '${subject}', '', '{}', 0, 0)`;
const open = "SELECT id FROM alert WHERE resolved_at IS NULL ORDER BY id";

const RETIRED = [
  volume("spare", "games"),
  "INSERT INTO variable (id, unit_id, key, kind, value, created_at, updated_at) VALUES ('var_u', 'unt_web', 'A', 'value', '', 0, 0)",
  "INSERT INTO variable (id, project_id, key, kind, value, created_at, updated_at) VALUES ('var_p', 'prj_games', 'A', 'value', '', 0, 0)",
  unit("after", "games", "10.0.0.3"),
  "INSERT INTO unit_dependency (unit_id, starts_after_unit_id) VALUES ('unt_after', 'unt_web')",
  "INSERT INTO domain_zone (zone, organisation_id, verified_at) VALUES ('a.example', 'org_a', 0)",
  "INSERT INTO domain_approval (organisation_id, updated_at) VALUES ('org_a', 0)",
  "INSERT INTO person (id, username, password_hash, created_at, updated_at) VALUES ('per_a', 'a', '', 0, 0)",
  "INSERT INTO token (id, person_id, name, secret_hash, created_at) VALUES ('tok_a', 'per_a', 'a', '', 0)",
  alert("unit", "unit:unt_web", "x"),
  alert("unit_subject", "node", "unit:unt_web"),
  alert("volume", "project:prj_sites", "volume:vol_spare"),
  alert("project", "project:prj_games", "x"),
  alert("organisation", "org:org_a", "x"),
  alert("token", "person:per_a", "token:tok_a"),
  alert("other", "node", "x"),
];

/** What nothing refers to any more goes with each of these, in this order. */
const RETIRES: ReadonlyArray<readonly [change: string, gone: string, left: ReadonlyArray<string>]> =
  [
    ["DELETE FROM unit_port WHERE id = 'prt_routed'", "SELECT path FROM domain_route", []],
    ["DELETE FROM domain_claim WHERE id = 'dom_shop'", "SELECT path FROM domain_route", []],
    [
      "UPDATE unit SET deleted_at = 1 WHERE id = 'unt_web'",
      `SELECT id FROM unit_port UNION ALL SELECT id FROM managed_file UNION ALL
      SELECT target FROM key_patch UNION ALL SELECT target FROM mount UNION ALL
      SELECT unit_id FROM unit_dependency UNION ALL SELECT id FROM domain_claim UNION ALL
      SELECT port_id FROM port_claim UNION ALL SELECT id FROM variable`,
      ["var_p"],
    ],
    [
      "UPDATE volume SET deleted_at = 1 WHERE id = 'vol_spare'",
      open,
      ["alr_organisation", "alr_other", "alr_project", "alr_token"],
    ],
    [
      "UPDATE project SET deleted_at = 1 WHERE id = 'prj_games'",
      `SELECT id FROM variable UNION ALL ${open}`,
      ["alr_organisation", "alr_other", "alr_token"],
    ],
    [
      "UPDATE organisation SET deleted_at = 1 WHERE id = 'org_a'",
      `SELECT zone FROM domain_zone UNION ALL SELECT organisation_id FROM domain_approval
      UNION ALL ${open}`,
      ["alr_other", "alr_token"],
    ],
    ["UPDATE token SET revoked_at = 1 WHERE id = 'tok_a'", open, ["alr_other"]],
  ];

const values = (query: string) =>
  CommitCoordinator.use(({ commit }) =>
    commit(
      WriteSql.use((sql) =>
        Effect.map(sql.unsafe(query).values, (rows) => ({
          result: Arr.map(rows, ([value]) => String(value)),
        })),
      ),
    ),
  );

const RefusingRow = Schema.Struct({ name: Schema.String });

const onScene = Effect.fn("onScene")(function* <A, E, R>(test: Effect.Effect<A, E, R>) {
  const directory = yield* TestStore.dataDir;
  const seeded = Effect.forEach(SCENE, run, { concurrency: 1 });
  return yield* Effect.andThen(seeded, test).pipe(TestStore.boot(TestStore.database(directory)));
});

layer(TestStore.platform, { buildPerTest: true })("store triggers", (it) => {
  it.effect("refuse, each, the write that would break what they keep", () =>
    onScene(
      Effect.gen(function* () {
        const refusing = yield* ReadDb.use((readDb) =>
          readDb.read(
            ReadSql.use(
              (sql) => sql`
                SELECT name FROM sqlite_master WHERE type = 'trigger' AND sql LIKE '%RAISE%'
              `,
            ).pipe(Rows.all(RefusingRow)),
          ),
        );
        assert.sameMembers(
          Arr.map(refusing, ({ name }) => name),
          Record.keys(REFUSED),
        );
        for (const [name, [write, says]] of Record.toEntries(REFUSED)) {
          const outcome = yield* Effect.result(run(write));
          assert.isTrue(Result.isFailure(outcome), name);
          assert.include(NodeUtil.inspect(outcome, { depth: 9 }), says, name);
        }
      }),
    ),
  );

  it.effect("count every change to what the gateway serves", () =>
    onScene(
      Effect.gen(function* () {
        for (const change of SERVED) {
          const before = yield* revision;
          yield* run(change);
          const after = yield* revision;
          assert.isAbove(after, before, change);
        }
      }),
    ),
  );

  it.effect("let go of what belonged to what is deleted, and end its alerts", () =>
    onScene(
      Effect.gen(function* () {
        yield* Effect.forEach(RETIRED, run, { concurrency: 1 });
        for (const [change, gone, left] of RETIRES) {
          if (change.includes("domain_claim")) yield* run(route("shop", "named"));
          yield* run(change);
          const found = yield* values(gone);
          assert.deepStrictEqual(found, left, change);
        }
      }),
    ),
  );

  it.effect("end a wait for a shared server once it is no longer shared", () =>
    onScene(
      Effect.gen(function* () {
        const share = `INSERT INTO share (id, source_organisation_id, scope, receiving_organisation_id, created_at)
          VALUES ('shr_db', 'org_b', 'unit:unt_db', 'org_a', 0)`;
        for (const statement of [
          "INSERT INTO organisation (id, name, created_at, updated_at) VALUES ('org_b', 'b', 0, 0)",
          project("theirs", "10.0.2.0/24").replace("org_a", "org_b"),
          unit("db", "theirs", "10.0.2.2"),
          unit("cache", "games", "10.0.0.4"),
          unit("bot", "games", "10.0.0.5"),
          share,
          "INSERT INTO unit_dependency (unit_id, starts_after_unit_id) VALUES ('unt_web', 'unt_db'), ('unt_bot', 'unt_cache')",
          "UPDATE unit SET wanted_state = 'running'",
          `INSERT INTO alert (id, kind, severity, scope, subject, summary, detail_json, related_json, raised_at, last_raised_at)
            VALUES ('alr_shared', 'dependency_ready_timeout', 'warning', 'unit:unt_web', 'unit:unt_web', '', '{}', '["unt_db"]', 0, 0),
              ('alr_own', 'dependency_ready_timeout', 'warning', 'unit:unt_bot', 'unit:unt_bot', '', '{}', '["unt_cache"]', 0, 0)`,
        ]) {
          yield* run(statement);
        }
        yield* run("UPDATE share SET revoked_at = 1");
        const waiting = yield* values(open);
        assert.deepStrictEqual(waiting, ["alr_own"]);
      }),
    ),
  );
});
