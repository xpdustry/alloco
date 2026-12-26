import * as NodeUtil from "node:util";

import { Access, BuiltInRoles, Ids, Permissions } from "@alloco/contract";
import * as SqliteClient from "@effect/sql-sqlite-bun/SqliteClient";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Order from "effect/Order";
import * as Schema from "effect/Schema";
import type { SqlError } from "effect/sql";
import { expectTypeOf } from "vitest";

import { CommitCoordinator } from "./Commit.ts";
import { installationId, ReadDb } from "./ReadDb.ts";
import { ReadSql, reader } from "./ReadSql.ts";
import * as Rows from "./Rows.ts";
import * as StoreSchema from "./Schema.ts";
import * as TestStore from "./TestStore.ts";
import { WriteDb } from "./WriteDb.ts";
import { type Tx, WriteSql } from "./WriteSql.ts";

const TABLES = [
  "alert",
  "backup",
  "backup_policy",
  "bootstrap_token",
  "build",
  "build_arg",
  "build_quota",
  "discord_message",
  "dns_record",
  "domain_approval",
  "domain_claim",
  "domain_route",
  "domain_zone",
  "effective_spec",
  "file_redaction",
  "gateway_fence",
  "health_finding",
  "history_entry",
  "installation",
  "integration",
  "invite",
  "key_patch",
  "managed_file",
  "membership",
  "metric_rollup",
  "mod_source",
  "mount",
  "operation",
  "operation_lock",
  "operation_step",
  "organisation",
  "person",
  "pin",
  "port_claim",
  "port_range",
  "project",
  "recipe",
  "recipe_revision",
  "recipe_revision_rewrite",
  "role",
  "run",
  "secret_version",
  "session",
  "share",
  "stop_intent",
  "token",
  "token_grant",
  "unit",
  "unit_dependency",
  "unit_port",
  "unit_source",
  "upload",
  "variable",
  "volume",
  "volume_allocation",
];

/** Every column that can name a secret version, by `table.column`: what keeps one alive. */
const SECRET_REF_SCANNED = [
  "build_arg.secret_version_id",
  "effective_spec.spec_json",
  "installation.docker_hub_secret_version_id",
  "installation.node_applied_json",
  "installation.node_settings_json",
  "installation.otlp_headers_secret_version_id",
  "integration.credential_secret_version_id",
  "operation_step.checkpoint_json",
  "operation.input_json",
  "variable.secret_version_id",
];

/** The other `*_json` and `*secret_version_id` columns, and why none names a secret version. */
const SECRET_REF_EXEMPT: Readonly<Record<string, string>> = {
  "alert.detail_json": "names and counts an alert shows, never a value",
  "alert.related_json": "the ids of units an alert also concerns",
  "backup_policy.destination_json": "a bucket and the integration id reaching it",
  "backup_policy.tiers_json": "retention counts",
  "backup.destination_json": "a bucket and the integration id reaching it",
  "domain_approval.hostnames_json": "hostnames a node admin approved",
  "domain_claim.last_check_json": "what a DNS check asked and heard, all of it public DNS",
  "health_finding.check_json": "a finding's text",
  "history_entry.detail_json": "history redacts secret values before it records",
  "history_entry.targets_json": "the ids an entry names",
  "installation.health_checks_json": "check results",
  "installation.offsite_backups_json": "which copies the bucket has, and why an upload failed",
  "installation.settings_json": "gateway and build settings, no credentials",
  "invite.additional_scopes_json": "scopes an invite joins beside its first",
  "key_patch.entries_json": "key patches fill no secret into a file",
  "operation_step.writer_states_json": "units and their states",
  "organisation.allowed_recipe_ids_json": "recipe ids",
  "project.look_json": "an icon and a colour, by name",
  "recipe.share_groups_json": "group names and ids",
  "role.permissions_json": "permission ids",
  "run.ready_probe_json": "a readiness check's answer",
  "unit.applied_limits_json": "resource limits",
  "unit.limits_json": "resource limits",
  "unit.mods_json": "a game and a folder path",
  "volume_allocation.preparation_json": "how a volume was prepared",
};

const ColumnRow = Schema.Struct({ place: Schema.String });
const BY_ID = Order.mapInput(Order.String, (role: { readonly id: string }) => role.id);
const ViewRow = Schema.Struct({ sql: Schema.String });
const RoleRow = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  permissions: Schema.fromJsonString(Schema.Array(Schema.String)),
});

const InstallationRow = Schema.Struct({
  id: Ids.InstallationId,
  event_seq: Schema.Literal(0),
  gateway_revision: Schema.Literal(0),
  key_fingerprint: Schema.Null,
  health_checks_json: Schema.Literal("[]"),
  settings_json: Schema.Literal("{}"),
});
const TableRow = Schema.Struct({ name: Schema.String, strict: Schema.Literal(1) });

const countOrganisations = ReadSql.use(
  (sql) => sql`SELECT count(*) AS count FROM organisation`,
).pipe(Rows.count);

const pragma = (name: string) =>
  ReadSql.use((sql) => Effect.map(sql`PRAGMA ${sql(name)}`.values, (rows) => rows[0]?.[0]));

/** Runs `write` in its own commit and reports whether SQLite accepted it. */
type Write = Effect.Effect<unknown, SqlError.SqlError, Tx>;

const accepts = Effect.fn("accepts")(function* (write: Write) {
  const commits = yield* CommitCoordinator;
  return yield* commits
    .commit(Effect.as(write, { result: true }))
    .pipe(Effect.catchTags({ StoreError: () => Effect.succeed(false) }));
});

/** Runs each write in turn and reports which SQLite accepted. */
const outcomes = (writes: ReadonlyArray<Write>) =>
  Effect.forEach(writes, (write) => accepts(write), { concurrency: 1 });

const store = Effect.fn("store")(function* <A, E, R>(effect: Effect.Effect<A, E, R>) {
  const directory = yield* TestStore.dataDir;
  return yield* effect.pipe(TestStore.boot(TestStore.database(directory)));
});

/** A directory that does not exist yet is never seeded from the template: it migrates from empty. */
const unseeded = Effect.fn("unseeded")(function* <A, E, R>(effect: Effect.Effect<A, E, R>) {
  const directory = yield* TestStore.dataDir;
  return yield* effect.pipe(TestStore.boot(TestStore.database(`${directory}/fresh`)));
});

layer(TestStore.platform, { buildPerTest: true })("store", (it) => {
  it.effect("migrates a fresh database to one installation row and STRICT tables", () =>
    unseeded(
      Effect.gen(function* () {
        const readDb = yield* ReadDb;
        yield* readDb.read(
          ReadSql.use((sql) => sql`SELECT * FROM installation`).pipe(Rows.one(InstallationRow)),
        );
        const tables = yield* readDb.read(
          ReadSql.use((sql) =>
            sql`
            SELECT name, strict FROM pragma_table_list
            WHERE schema = 'main' AND type = 'table' AND name NOT LIKE 'sqlite_%'
              AND name <> 'effect_sql_migrations'
            ORDER BY name
          `.pipe(Rows.all(TableRow)),
          ),
        );
        assert.deepStrictEqual(
          Arr.map(tables, (table) => table.name),
          TABLES,
        );
      }),
    ),
  );

  it.effect("keeps alive every secret version a column can name, or says why not", () =>
    unseeded(
      Effect.gen(function* () {
        const readDb = yield* ReadDb;
        const [columns, [view]] = yield* readDb.read(
          ReadSql.use((sql) =>
            Effect.all(
              [
                sql`
                SELECT t.name || '.' || c.name AS place
                FROM pragma_table_list t, pragma_table_info(t.name) c
                WHERE t.schema = 'main' AND t.type = 'table'
                  AND (c.name GLOB '*_json' OR c.name GLOB '*secret_version_id')
                ORDER BY place
              `.pipe(Rows.all(ColumnRow)),
                sql`SELECT sql FROM sqlite_master WHERE name = 'active_secret_ref'`.pipe(
                  Rows.all(ViewRow),
                ),
              ],
              { concurrency: 1 },
            ),
          ),
        );
        assert.deepStrictEqual(
          Arr.map(columns, (column) => column.place),
          [...SECRET_REF_SCANNED, ...Object.keys(SECRET_REF_EXEMPT)].toSorted(),
          "a new column that may name a secret version is scanned, or exempt with a reason",
        );
        for (const place of SECRET_REF_SCANNED) {
          const [table = "", column = ""] = place.split(".");
          for (const name of [table, column]) {
            assert.match(view?.sql ?? "", new RegExp(`\\b${name}\\b`, "u"), `reads ${place}`);
          }
        }
      }),
    ),
  );

  it.effect("seeds the built-in roles as the live ones still are", () =>
    unseeded(
      Effect.gen(function* () {
        const readDb = yield* ReadDb;
        const roles = yield* readDb.read(
          ReadSql.use((sql) =>
            sql`
            SELECT id, name, permissions_json AS permissions
            FROM role WHERE organisation_id IS NULL ORDER BY id
          `.pipe(Rows.all(RoleRow)),
          ),
        );
        // A change to a built-in role ships as a migration of its own, which keeps this true.
        assert.deepStrictEqual(
          roles,
          Arr.map(Arr.sort(Access.BUILT_IN_ROLES, BY_ID), ({ id, name, permissions }) => ({
            id,
            name,
            permissions,
          })),
        );
      }),
    ),
  );

  it.effect("refuses to open a database a newer alloco migrated, and leaves it as it was", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      const newer = StoreSchema.LATEST_MIGRATION + 1;
      yield* Effect.gen(function* () {
        const commits = yield* CommitCoordinator;
        yield* commits.commit(
          Effect.as(
            WriteSql.use(
              (sql) =>
                sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (${newer}, 'future')`,
            ),
            { result: undefined },
          ),
        );
      }).pipe(TestStore.boot(TestStore.database(directory)));

      const refused = yield* Effect.flip(
        Effect.void.pipe(TestStore.boot(TestStore.database(directory))),
      );
      assert.strictEqual(refused._tag, "StoreUnusable");
      const said = refused.message;
      assert.include(
        said,
        `has schema version ${newer}, newer than this alloco's ${StoreSchema.LATEST_MIGRATION}`,
      );
      assert.include(said, "alloco recover restore-db");

      const recorded = yield* Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* SqliteClient.make({
            filename: TestStore.databaseFile(directory),
            readonly: true,
          });
          return yield* sql`SELECT max(migration_id) AS count FROM effect_sql_migrations`.pipe(
            Rows.count,
          );
        }),
      );
      assert.strictEqual(recorded, newer);
    }),
  );

  it.effect("opens both connections with WAL, foreign keys and a short busy wait", () =>
    store(
      Effect.gen(function* () {
        const writeDb = yield* WriteDb;
        const readDb = yield* ReadDb;
        const writer = yield* Effect.all(
          {
            journalMode: pragma("journal_mode"),
            foreignKeys: pragma("foreign_keys"),
            synchronous: pragma("synchronous"),
            busyTimeout: pragma("busy_timeout"),
          },
          { concurrency: 1 },
        ).pipe(Effect.provideService(ReadSql, reader(writeDb.sql)));
        const pragmas = yield* readDb.read(
          Effect.all(
            {
              journalMode: pragma("journal_mode"),
              foreignKeys: pragma("foreign_keys"),
              busyTimeout: pragma("busy_timeout"),
            },
            { concurrency: 1 },
          ),
        );
        assert.deepStrictEqual(writer, {
          journalMode: "wal",
          foreignKeys: 1,
          synchronous: 2,
          busyTimeout: 250,
        });
        assert.deepStrictEqual(pragmas, { journalMode: "wal", foreignKeys: 1, busyTimeout: 250 });
      }),
    ),
  );

  it.effect("reads on the read-only connection, commits on the write one", () =>
    store(
      Effect.gen(function* () {
        const readDb = yield* ReadDb;
        const commits = yield* CommitCoordinator;
        const writeDb = yield* WriteDb;
        const read = yield* readDb.read(ReadSql);
        // @ts-expect-error -- a read cannot insert records.
        assert.isUndefined(read.insert);
        // @ts-expect-error -- a read cannot update records.
        assert.isUndefined(read.update);
        // @ts-expect-error -- a read cannot update a batch.
        assert.isUndefined(read.updateValues);
        // @ts-expect-error -- a read cannot execute unchecked SQL.
        assert.isUndefined(read.unsafe);
        const insert = TestStore.insertOrganisation("org_x", "acme");
        // @ts-expect-error -- a write requires the transaction's WriteSql.
        expectTypeOf(insert).toExtend<Parameters<typeof readDb.read>[0]>();
        // @ts-expect-error -- a snapshot has the same read-only boundary.
        expectTypeOf(insert).toExtend<Parameters<typeof readDb.snapshotRead>[1]>();
        const committed = yield* commits.commit(Effect.map(WriteSql, (result) => ({ result })));
        assert.strictEqual(committed, writeDb.sql);

        const refused = yield* Effect.flip(
          readDb.read(ReadSql.use((sql) => sql`DELETE FROM organisation`)),
        );
        assert.strictEqual(refused._tag, "StoreError");
        assert.match(NodeUtil.inspect(refused.cause, { depth: null }), /readonly database/);
        const inside = yield* commits.commit(
          Effect.gen(function* () {
            yield* insert;
            const query = yield* ReadSql;
            assert.isFalse("insert" in query || "update" in query || "updateValues" in query);
            return { result: yield* countOrganisations };
          }),
        );
        assert.strictEqual(inside, 1);
        const count = yield* readDb.read(countOrganisations);
        assert.strictEqual(count, 1);

        const multi = yield* Effect.exit(
          readDb.read(
            ReadSql.use((sql) => sql`SELECT 1 AS count UNION ALL SELECT 2 AS count`).pipe(
              Rows.count,
            ),
          ),
        );
        assert.isTrue(Exit.isFailure(multi) && Cause.hasDies(multi.cause));
        const empty = yield* Effect.exit(
          readDb.read(ReadSql.use((sql) => sql`SELECT 1 AS count WHERE 0`).pipe(Rows.count)),
        );
        assert.isTrue(Exit.isFailure(empty) && Cause.hasDies(empty.cause));
      }),
    ),
  );

  it.effect("rejects nested commits in reads and writes", () =>
    store(
      Effect.gen(function* () {
        const readDb = yield* ReadDb;
        const commits = yield* CommitCoordinator;
        const nested = CommitCoordinator.use((inner) =>
          inner.commit(Effect.succeed({ result: undefined })),
        );
        // @ts-expect-error -- reads cannot require the coordinator.
        expectTypeOf(nested).toExtend<Parameters<typeof readDb.read>[0]>();
        const body = Effect.as(nested, { result: undefined });
        // @ts-expect-error -- a write cannot require the coordinator.
        expectTypeOf(body).toExtend<Parameters<typeof commits.commit>[0]>();
        const captured = commits.commit(Effect.succeed({ result: undefined }));
        const exit = yield* Effect.exit(commits.commit(Effect.as(captured, { result: undefined })));
        assert.isTrue(Exit.isFailure(exit) && Cause.hasDies(exit.cause));
      }),
    ),
  );

  it.effect("pairs a snapshot with the event_seq it saw, whatever commits meanwhile", () =>
    store(
      Effect.gen(function* () {
        const readDb = yield* ReadDb;
        const commits = yield* CommitCoordinator;
        const reading = yield* Deferred.make<void>();
        const gate = yield* Deferred.make<void>();
        const first = yield* Ids.make("org");
        const second = yield* Ids.make("org");

        yield* commits.commit(
          Effect.as(TestStore.insertOrganisation(first, "before"), {
            result: undefined,
            events: [TestStore.draft("resource.deleted", first)],
          }),
        );

        const pinned = yield* readDb
          .snapshotRead(
            "epoch",
            Effect.gen(function* () {
              yield* Deferred.succeed(reading, undefined);
              yield* Deferred.await(gate);
              return yield* countOrganisations;
            }),
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(reading);

        yield* commits.commit(
          Effect.as(TestStore.insertOrganisation(second, "during"), {
            result: undefined,
            events: [
              TestStore.draft("resource.deleted", second),
              TestStore.draft("rights.changed", second),
            ],
          }),
        );
        yield* Deferred.succeed(gate, undefined);

        const before = yield* Fiber.join(pinned);
        const after = yield* readDb.snapshotRead("epoch", countOrganisations);
        assert.deepStrictEqual(before, { cursor: "epoch:1", eventSeq: 1, value: 1 });
        assert.deepStrictEqual(after, { cursor: "epoch:3", eventSeq: 3, value: 2 });
      }),
    ),
  );

  it.effect("backs up to a standalone database, without the key ring", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* TestStore.dataDir;
      const destination = yield* TestStore.dataDir;
      const backupFile = `${destination}/backup.db`;
      const id = yield* Ids.make("org");
      // A stale, world-readable file in the way is taken over private before anything is copied.
      yield* fs.writeFileString(backupFile, "stale", { mode: 0o644 });
      yield* fs.chmod(backupFile, 0o644);

      yield* Effect.gen(function* () {
        const commits = yield* CommitCoordinator;
        const writeDb = yield* WriteDb;
        yield* commits.commit(
          Effect.as(TestStore.insertOrganisation(id, "acme"), {
            result: undefined,
            events: [TestStore.draft("resource.deleted", id)],
          }),
        );
        yield* writeDb.backup(backupFile);

        // Refuses aliasing the live DB or following a symlink destination, without damaging targets.
        const selfAlias = yield* Effect.flip(writeDb.backup(writeDb.filename));
        assert.strictEqual(selfAlias._tag, "StoreError");
        const scratch = yield* TestStore.dataDir;
        const victim = `${scratch}/victim.txt`;
        const link = `${scratch}/link.db`;
        yield* fs.writeFileString(victim, "keep-me");
        yield* fs.symlink(victim, link);
        const symRefused = yield* Effect.flip(writeDb.backup(link));
        assert.strictEqual(symRefused._tag, "StoreError");
        const victimBody = yield* fs.readFileString(victim);
        assert.strictEqual(victimBody, "keep-me");
      }).pipe(TestStore.boot(TestStore.layer(directory)));

      const keyRingExists = yield* fs.exists(TestStore.keyFile(directory));
      const backedUp = yield* fs.readDirectory(destination);
      const backupInfo = yield* fs.stat(backupFile);
      const restored = yield* SqliteClient.make({ filename: backupFile, readonly: true });
      const organisations = yield* countOrganisations.pipe(
        Effect.provideService(ReadSql, reader(restored)),
      );
      const eventSeq = yield* restored`SELECT event_seq FROM installation`.values;
      const integrity = yield* restored.unsafe("PRAGMA integrity_check").values;

      assert.isTrue(keyRingExists, "the source has a key ring to leave out");
      assert.deepStrictEqual(backedUp, ["backup.db"]);
      assert.strictEqual(backupInfo.mode & 0o777, 0o600);
      assert.strictEqual(organisations, 1);
      assert.deepStrictEqual(eventSeq, [[1]]);
      assert.deepStrictEqual(integrity, [["ok"]]);
    }),
  );

  it.effect("keeps only lowercase hex sha256 digests as a build's image and manifest", () =>
    store(
      Effect.gen(function* () {
        const org = yield* Ids.make("org");
        const project = yield* Ids.make("prj");
        const hex = `sha256:${"0a".repeat(32)}`;
        const build = (imageId: string | null, manifestDigest: string | null) =>
          WriteSql.use((sql) =>
            Effect.flatMap(Ids.make("bld"), (id) =>
              Effect.flatMap(
                Ids.make("op"),
                (operation) => sql`
                  INSERT INTO build (id, project_id, repository, ref, operation_id, actor,
                    image_id, manifest_digest, created_at)
                  VALUES (${id}, ${project}, 'https://git.example.com/app', 'main', ${operation},
                    'system', ${imageId}, ${manifestDigest}, 0)
                `,
              ),
            ),
          );
        const kept = yield* outcomes([
          TestStore.insertOrganisation(org, "builders"),
          WriteSql.use(
            (sql) => sql`
            INSERT INTO project (id, organisation_id, name, subnet, created_at, updated_at)
            VALUES (${project}, ${org}, 'web', '10.0.0.0/24', 0, 0)
          `,
          ),
          build(hex, hex),
          build(null, null),
          build(`sha256:${"z".repeat(64)}`, null),
          build(`sha256:${"0A".repeat(32)}`, null),
          build(hex.slice(0, -1), null),
          build(null, `sha256:${"z".repeat(64)}`),
          build(null, `md5:${"0".repeat(67)}`),
        ]);
        assert.deepStrictEqual(kept, [true, true, true, true, false, false, false, false, false]);
      }),
    ),
  );

  it.effect("keeps the node's own permissions on the node, in roles and in token grants", () =>
    store(
      Effect.gen(function* () {
        const org = yield* Ids.make("org");
        const person = yield* Ids.make("per");
        const token = yield* Ids.make("tok");
        const role = (name: string, owner: string | null, permissions: string) =>
          WriteSql.use((sql) =>
            Effect.flatMap(
              Ids.make("rol"),
              (id) => sql`
                INSERT INTO role (id, organisation_id, name, permissions_json, created_at,
                  updated_at)
                VALUES (${id}, ${owner}, ${name}, ${permissions}, 0, 0)
              `,
            ),
          );
        const grant = (scope: string, permission: string) =>
          WriteSql.use(
            (sql) => sql`
              INSERT INTO token_grant (token_id, scope, permission, created_at)
              VALUES (${token}, ${scope}, ${permission}, 0)
            `,
          );
        const placed = yield* outcomes([
          TestStore.insertOrganisation(org, "acme"),
          WriteSql.use(
            (sql) => sql`
              INSERT INTO person (id, username, password_hash, created_at, updated_at)
              VALUES (${person}, 'ada', 'hash', 0, 0)
            `,
          ),
          WriteSql.use(
            (sql) => sql`
              INSERT INTO token (id, person_id, name, secret_hash, created_at, expires_at)
              VALUES (${token}, ${person}, 'ci', 'h', 0, 9)
            `,
          ),
        ]);
        assert.deepStrictEqual(placed, [true, true, true]);
        const roles = yield* outcomes([
          role("check 1", org, `["files.read","members.read"]`),
          role("check 2", null, `["node.read","people.manage"]`),
          role("check 3", org, `["files.read","node.read"]`),
          role("check 4", org, `["people.manage"]`),
          // A list, of JSON.
          role("check 5", org, `{"files.read":true}`),
          role("check 6", org, `files.read`),
        ]);
        assert.deepStrictEqual(roles, [true, true, false, false, false, false]);
        const grants = yield* outcomes([
          grant("node", "node.access"),
          grant(`org:${org}`, "files.read"),
          grant(`org:${org}`, "node.read"),
          grant(`org:${org}`, "people.manage"),
          // Each permission once on a place.
          grant(`org:${org}`, "files.read"),
        ]);
        assert.deepStrictEqual(grants, [true, true, false, false, false]);
        // The tables tell the node's own permissions by their names: the catalog must keep to it.
        assert.deepStrictEqual(
          Arr.filter(Permissions.PERMISSION_IDS, (each) => /^(?:node|people)\./u.test(each)),
          Permissions.sorted(Permissions.NODE_ONLY),
        );
      }),
    ),
  );

  it.effect("keeps invites to their place, one open invite per code, and following yes or no", () =>
    store(
      Effect.gen(function* () {
        const org = yield* Ids.make("org");
        const person = yield* Ids.make("per");
        const invite = (
          organisation: string | null,
          scope: string,
          role: string,
          codeHash: string,
        ) =>
          WriteSql.use((sql) =>
            Effect.flatMap(
              Ids.make("inv"),
              (id) => sql`
                INSERT INTO invite (id, organisation_id, role_id, scope, code_hash,
                  created_by_person_id, created_at, expires_at)
                VALUES (${id}, ${organisation}, ${role}, ${scope}, ${codeHash}, ${person}, 0, 9)
              `,
            ),
          );
        const token = (follows: number) =>
          WriteSql.use((sql) =>
            Effect.flatMap(
              Ids.make("tok"),
              (id) => sql`
                INSERT INTO token (id, person_id, name, secret_hash, created_at, expires_at,
                  follows_owner)
                VALUES (${id}, ${person}, ${id}, ${id}, 0, 9, ${follows})
              `,
            ),
          );
        const placed = yield* outcomes([
          TestStore.insertOrganisation(org, "acme"),
          WriteSql.use(
            (sql) => sql`
              INSERT INTO person (id, username, password_hash, created_at, updated_at)
              VALUES (${person}, 'ada', 'hash', 0, 0)
            `,
          ),
        ]);
        assert.deepStrictEqual(placed, [true, true]);
        const invites = yield* outcomes([
          invite(org, `org:${org}`, BuiltInRoles.VIEWER_ROLE_ID, "acme"),
          invite(null, "node", BuiltInRoles.NODE_VIEWER_ROLE_ID, "node"),
          // Into an organisation, it names it; to the node, it is in none.
          invite(null, `org:${org}`, BuiltInRoles.VIEWER_ROLE_ID, "nowhere"),
          invite(org, "node", BuiltInRoles.NODE_VIEWER_ROLE_ID, "somewhere"),
          // No two open invites share a code.
          invite(null, "node", BuiltInRoles.NODE_VIEWER_ROLE_ID, "node"),
        ]);
        assert.deepStrictEqual(invites, [true, true, false, false, false]);
        const tokens = yield* outcomes([token(0), token(1), token(2)]);
        assert.deepStrictEqual(tokens, [true, true, false], "following is yes or no");
      }),
    ),
  );

  it.effect(
    "keeps backups to their kinds: one upload at a time, exports on the node, manual ones forever, only a safety one pinned",
    () =>
      store(
        Effect.gen(function* () {
          const org = yield* Ids.make("org");
          const project = yield* Ids.make("prj");
          const volume = yield* Ids.make("vol");
          const manual = yield* Ids.make("bak");
          const safety = yield* Ids.make("bak");
          const local = '{"kind":"local"}';
          const s3 = '{"kind":"s3","integrationId":"int_00000000000000000000000001"}';
          const backup = (
            id: string,
            kind: string,
            destination: string,
            expiresAt: number | null,
          ) =>
            WriteSql.use(
              (sql) => sql`
                INSERT INTO backup (id, project_id, volume_id, volume_name, destination_json, kind,
                  object_key, state, uploaded_by, created_at, expires_at)
                VALUES (${id}, ${project}, ${volume}, 'world', ${destination}, ${kind},
                  ${`${volume}/${id}`}, 'running',
                  ${kind === "uploaded" ? "person:per_00000000000000000000000001" : null}, 0,
                  ${expiresAt})
              `,
            );
          const fresh = (kind: string, destination: string, expiresAt: number | null) =>
            Effect.flatMap(Ids.make("bak"), (id) => backup(id, kind, destination, expiresAt));
          const pin = (id: string) =>
            WriteSql.use(
              (sql) => sql`UPDATE volume SET restore_safety_id = ${id} WHERE id = ${volume}`,
            );
          const placed = yield* outcomes([
            TestStore.insertOrganisation(org, "acme"),
            WriteSql.use(
              (sql) => sql`
                INSERT INTO project (id, organisation_id, name, subnet, created_at, updated_at)
                VALUES (${project}, ${org}, 'games', '10.0.0.0/24', 0, 0)
              `,
            ),
            WriteSql.use(
              (sql) => sql`
                INSERT INTO volume (id, project_id, name, cap_bytes, created_at, updated_at)
                VALUES (${volume}, ${project}, 'world', 0, 0, 0)
              `,
            ),
            backup(manual, "manual", local, null),
            backup(safety, "safety", local, null),
          ]);
          assert.deepStrictEqual(placed, [true, true, true, true, true]);
          const kept = yield* outcomes([
            fresh("uploaded", local, 99),
            // One upload arrives into a volume at a time.
            fresh("uploaded", local, 99),
            // An export stays on the node.
            fresh("export", s3, 99),
            // A manual backup never expires.
            fresh("manual", local, 99),
            pin(manual),
            pin(safety),
          ]);
          assert.deepStrictEqual(kept, [true, false, false, false, false, true]);
        }),
      ),
  );

  it.effect("keeps each recipe revision as it was written", () =>
    store(
      Effect.gen(function* () {
        const recipe = yield* Ids.make("rcp");
        const revision = yield* Ids.make("rcv");
        const kept = yield* outcomes([
          WriteSql.use(
            (sql) => sql`
              INSERT INTO recipe (id, slug, name, created_at, updated_at)
              VALUES (${recipe}, 'paper', 'Paper', 0, 0)
            `,
          ),
          WriteSql.use(
            (sql) => sql`
              INSERT INTO recipe_revision (id, recipe_id, number, yaml, hash, created_at)
              VALUES (${revision}, ${recipe}, 1, 'slug: paper', 'sha256:0', 0)
            `,
          ),
          WriteSql.use((sql) => sql`UPDATE recipe_revision SET yaml = '' WHERE id = ${revision}`),
        ]);
        assert.deepStrictEqual(kept, [true, true, false]);
      }),
    ),
  );

  it.effect("lets deleted, revoked and inactive rows give their names back", () =>
    store(
      Effect.gen(function* () {
        const org = yield* Ids.make("org");
        const other = yield* Ids.make("org");
        const reborn = yield* Ids.make("org");
        const project = yield* Ids.make("prj");
        const nextProject = yield* Ids.make("prj");
        const share = yield* Ids.make("shr");
        const nextShare = yield* Ids.make("shr");
        const volume = yield* Ids.make("vol");
        const nextVolume = yield* Ids.make("vol");
        const allocation = yield* Ids.make("val");
        const nextAllocation = yield* Ids.make("val");
        const insertProject = (id: string, subnet: string) =>
          WriteSql.use(
            (sql) => sql`
          INSERT INTO project (id, organisation_id, name, subnet, created_at, updated_at)
          VALUES (${id}, ${other}, 'web', ${subnet}, 0, 0)
        `,
          );
        const insertShare = (id: string) =>
          WriteSql.use(
            (sql) => sql`
          INSERT INTO share (id, source_organisation_id, scope, receiving_organisation_id, created_at)
          VALUES (${id}, ${other}, ${`org:${other}`}, ${reborn}, 0)
        `,
          );
        const insertAllocation = (id: string, volumeId: string) =>
          WriteSql.use(
            (sql) => sql`
          INSERT INTO volume_allocation (id, volume_id, directory, quota_project_id, created_at)
          VALUES (${id}, ${volumeId}, ${`/data/${id}`}, 7, 0)
        `,
          );

        const organisations = yield* outcomes([
          TestStore.insertOrganisation(org, "acme"),
          TestStore.insertOrganisation(other, "other"),
          TestStore.insertOrganisation(reborn, "acme"),
          WriteSql.use((sql) => sql`UPDATE organisation SET deleted_at = 1 WHERE id = ${org}`),
          TestStore.insertOrganisation(reborn, "acme"),
        ]);
        assert.deepStrictEqual(organisations, [true, true, false, true, true]);

        const projects = yield* outcomes([
          insertProject(project, "10.42.1.0/24"),
          insertProject(nextProject, "10.42.2.0/24"),
          WriteSql.use((sql) => sql`UPDATE project SET deleted_at = 1 WHERE id = ${project}`),
          insertProject(nextProject, "10.42.1.0/24"),
        ]);
        assert.deepStrictEqual(projects, [true, false, true, true], "name and subnet");

        const shares = yield* outcomes([
          insertShare(share),
          insertShare(nextShare),
          WriteSql.use((sql) => sql`UPDATE share SET revoked_at = 1 WHERE id = ${share}`),
          insertShare(nextShare),
        ]);
        assert.deepStrictEqual(shares, [true, false, true, true]);

        const allocations = yield* outcomes([
          WriteSql.use(
            (sql) => sql`
            INSERT INTO volume
              (id, project_id, name, cap_bytes, owner_uid, owner_gid, created_at, updated_at)
            VALUES (${volume}, ${nextProject}, 'data', 0, 1000, 1000, 0, 0),
              (${nextVolume}, ${nextProject}, 'more', 0, 1000, 1000, 0, 0)
          `,
          ),
          insertAllocation(allocation, volume),
          insertAllocation(nextAllocation, nextVolume),
          WriteSql.use(
            (sql) => sql`UPDATE volume_allocation SET released_at = 1 WHERE id = ${allocation}`,
          ),
          insertAllocation(nextAllocation, nextVolume),
        ]);
        assert.deepStrictEqual(allocations, [true, true, false, true, true], "quota project id");
      }),
    ),
  );

  it.effect(
    "keeps history immutable, allows retention pruning, and enforces range & file invariants on update",
    () =>
      store(
        Effect.gen(function* () {
          const org = yield* Ids.make("org");
          const project = yield* Ids.make("prj");
          const unit = yield* Ids.make("unt");
          const entry = yield* Ids.make("aud");
          const range = yield* Ids.make("rng");
          const secondRange = yield* Ids.make("rng");
          const managedFile = yield* Ids.make("mfl");
          const insertRange = (id: string, from: number, to: number) =>
            WriteSql.use(
              (sql) => sql`
            INSERT INTO port_range (id, organisation_id, from_port, to_port, created_at)
            VALUES (${id}, ${org}, ${from}, ${to}, 0)
          `,
            );

          const history = yield* outcomes([
            TestStore.insertOrganisation(org, "acme"),
            WriteSql.use(
              (sql) => sql`
            INSERT INTO history_entry (id, at, actor, verb) VALUES (${entry}, 0, 'system', 'booted')
          `,
            ),
            // Each entry once.
            WriteSql.use(
              (sql) => sql`
            INSERT INTO history_entry (id, at, actor, verb) VALUES (${entry}, 1, 'system', 'again')
          `,
            ),
            WriteSql.use(
              (sql) => sql`UPDATE history_entry SET verb = 'edited' WHERE id = ${entry}`,
            ),
            WriteSql.use((sql) => sql`DELETE FROM history_entry WHERE id = ${entry}`),
          ]);
          assert.deepStrictEqual(history, [true, true, false, false, true]);

          const ranges = yield* outcomes([
            insertRange(range, 25_000, 25_099),
            insertRange("rng_overlapping", 25_050, 25_150),
            insertRange(secondRange, 26_000, 26_099),
            WriteSql.use(
              (sql) => sql`
            UPDATE port_range SET from_port = 25_050, to_port = 25_150 WHERE id = ${secondRange}
          `,
            ),
            WriteSql.use(
              (sql) => sql`
            UPDATE port_range SET from_port = 26_000, to_port = 26_199 WHERE id = ${secondRange}
          `,
            ),
            WriteSql.use((sql) => sql`UPDATE port_range SET released_at = 1 WHERE id = ${range}`),
            insertRange("rng_reused", 25_050, 25_150),
            WriteSql.use(
              (sql) => sql`UPDATE port_range SET released_at = NULL WHERE id = ${range}`,
            ),
          ]);
          assert.deepStrictEqual(ranges, [true, false, true, false, true, true, true, false]);

          const filesAndPatches = yield* outcomes([
            WriteSql.use(
              (sql) => sql`
            INSERT INTO project (id, organisation_id, name, subnet, created_at, updated_at)
            VALUES (${project}, ${org}, 'game', '10.42.9.0/24', 0, 0)
          `,
            ),
            WriteSql.use(
              (sql) => sql`
            INSERT INTO unit
              (id, project_id, name, kind, bridge_ip, limits_json, wanted_state, created_at, updated_at)
            VALUES (${unit}, ${project}, 'paper', 'game', '10.42.9.2', '{}', 'stopped', 0, 0)
          `,
            ),
            WriteSql.use(
              (sql) => sql`
            INSERT INTO managed_file
              (id, unit_id, target, kind, content, created_at, updated_at)
            VALUES (${managedFile}, ${unit}, '/data/ops.json', 'text', '[]', 0, 0)
          `,
            ),
            WriteSql.use(
              (sql) => sql`
            INSERT INTO key_patch
              (unit_id, target, format, entries_json, created_at, updated_at)
            VALUES (${unit}, '/data/server.properties', 'properties', '{}', 0, 0)
          `,
            ),
            WriteSql.use(
              (sql) => sql`
            UPDATE key_patch SET target = '/data/ops.json'
            WHERE unit_id = ${unit} AND target = '/data/server.properties'
          `,
            ),
            WriteSql.use(
              (sql) => sql`
            UPDATE managed_file SET target = '/data/server.properties' WHERE id = ${managedFile}
          `,
            ),
          ]);
          assert.deepStrictEqual(filesAndPatches, [true, true, true, true, false, false]);
        }),
      ),
  );

  it.effect(
    "gives each fresh TestStore database a unique installation id while preserving it on reopen",
    () =>
      Effect.gen(function* () {
        const firstDir = yield* TestStore.dataDir;
        const secondDir = yield* TestStore.dataDir;
        const first = yield* installationId.pipe(TestStore.boot(TestStore.database(firstDir)));
        const second = yield* installationId.pipe(TestStore.boot(TestStore.database(secondDir)));
        const reopened = yield* installationId.pipe(TestStore.boot(TestStore.database(firstDir)));
        assert.notStrictEqual(first, second);
        assert.strictEqual(reopened, first);
      }),
  );
});
