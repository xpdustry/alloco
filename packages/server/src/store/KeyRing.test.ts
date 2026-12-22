import * as NodeSqlite from "node:sqlite";

import { Ids } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Order from "effect/Order";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";
import * as TestClock from "effect/testing/TestClock";

import { CommitCoordinator } from "./Commit.ts";
import { checkKeyFile } from "./KeyFile.ts";
import { type Aad, KeyRing, layer as keyRingLayer } from "./KeyRing.ts";
import { ReadDb } from "./ReadDb.ts";
import { Secrets, type SecretScope } from "./Secrets.ts";
import * as TestStore from "./TestStore.ts";

const decodeFingerprint = Schema.decodeUnknownEffect(
  Schema.Tuple([Schema.Struct({ key_fingerprint: Schema.NullOr(Schema.String) })]),
);
const decodeIds = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ id: Schema.String })));
const decodeDigests = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ digest: Schema.String })),
);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

/** What the shared preflight refused a boot for, by problem code. */
const refusedFor = (error: { readonly _tag: string }) =>
  "problems" in error && Array.isArray(error.problems)
    ? error.problems.map((problem: { readonly code: string }) => problem.code)
    : [error._tag];

/** The fingerprint a database records, read straight from the file without booting it. */
const recordedFingerprint = (directory: string) =>
  Effect.sync(() => {
    const db = new NodeSqlite.DatabaseSync(TestStore.databaseFile(directory), { readOnly: true });
    try {
      return db.prepare("SELECT key_fingerprint FROM installation").get()?.["key_fingerprint"];
    } finally {
      db.close();
    }
  });

const sorted = (values: ReadonlyArray<string>) => Arr.sort(values, Order.String);

/** The fingerprint of the key the database was sealed with, once it has one. */
const fingerprint = Effect.gen(function* () {
  const readDb = yield* ReadDb;
  const [row] = yield* readDb.read(
    SqlClient.SqlClient.use((sql) =>
      sql`SELECT key_fingerprint FROM installation`.pipe(Effect.flatMap(decodeFingerprint)),
    ),
  );
  return row.key_fingerprint;
});

const secretIds = Effect.gen(function* () {
  const readDb = yield* ReadDb;
  const rows = yield* readDb.read(
    SqlClient.SqlClient.use((sql) =>
      sql`SELECT id FROM secret_version ORDER BY id`.pipe(Effect.flatMap(decodeIds)),
    ),
  );
  return Arr.map(rows, (row) => row.id);
});

const createSecret = Effect.fn("createSecret")(function* (
  keyName: string,
  value: string,
  scope: SecretScope = "node",
) {
  const commits = yield* CommitCoordinator;
  const secrets = yield* Secrets;
  return yield* commits.commit(
    Effect.map(
      secrets.createVersion({ scope, keyName, plaintext: Redacted.make(value) }),
      (result) => ({ result }),
    ),
  );
});

const reveal = Effect.fn("reveal")(function* (id: Ids.SecretVersionId) {
  const secrets = yield* Secrets;
  const opened = yield* secrets.decryptVersion(id);
  return Redacted.value(opened);
});

const keyText = Effect.fn("keyText")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString(TestStore.keyFile(directory));
});

const digestMatches = Effect.fn("digestMatches")(function* (digest: string) {
  const keyRing = yield* KeyRing;
  return yield* keyRing.hmacMatches("request", "payload", digest);
});

/** One boot on `directory`; a second call is a restart with the same files. */
const boot = (directory: string) => TestStore.boot(TestStore.layer(directory));

const readOnlyLayer = (directory: string) =>
  keyRingLayer({ path: TestStore.keyFile(directory), readOnly: true }).pipe(
    Layer.provideMerge(TestStore.database(directory)),
  );

const AAD: Aad = { table: "secret_version", rowId: "scv_1", scope: "org:org_1", keyName: "TOKEN" };

layer(TestStore.platform, { buildPerTest: true })("store/KeyRing", (it) => {
  it.effect("creates a private key on first boot, records it, and keeps it on the next", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* TestStore.dataDir;
      const first = yield* fingerprint.pipe(boot(directory));
      const info = yield* fs.stat(TestStore.keyFile(directory));
      const text = yield* keyText(directory);
      const files = yield* fs.readDirectory(directory);

      const second = yield* fingerprint.pipe(boot(directory));
      const textAfterRestart = yield* keyText(directory);

      assert.match(first ?? "", /^[0-9a-f]{64}$/u);
      assert.strictEqual(info.mode & 0o777, 0o600);
      assert.match(text, /^[0-9a-f]{64}\n$/u);
      assert.notInclude(text, first ?? "", "the fingerprint does not give the key away");
      assert.deepStrictEqual(sorted(files), ["alloco.db", "master.key"]);
      assert.strictEqual(second, first);
      assert.strictEqual(textAfterRestart, text);
    }),
  );

  it.effect("opens only what it sealed, for the row it sealed it for", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      yield* Effect.gen(function* () {
        const keyRing = yield* KeyRing;
        const sealed = yield* keyRing.seal(AAD, Redacted.make("hunter2"));
        const again = yield* keyRing.seal(AAD, Redacted.make("hunter2"));
        const opened = yield* keyRing.open(AAD, sealed);
        const flipped = Uint8Array.from(sealed);
        flipped[flipped.length - 1] = (flipped.at(-1) ?? 0) ^ 1;
        const reformatted = Uint8Array.from(sealed);
        reformatted[0] = 2;

        const refusals = yield* Effect.forEach(
          [
            { ...AAD, table: "integration" },
            { ...AAD, rowId: "scv_2" },
            { ...AAD, scope: "org:org_2" },
            { ...AAD, keyName: "PASSWORD" },
            { ...AAD, rowId: "scv_", scope: "1org:org_1" },
          ],
          (aad) => Effect.flip(keyRing.open(aad, sealed)),
          { concurrency: 1 },
        );
        const tampered = yield* Effect.flip(keyRing.open(AAD, flipped));
        const unknownFormat = yield* Effect.flip(keyRing.open(AAD, reformatted));
        const truncated = yield* Effect.flip(keyRing.open(AAD, sealed.subarray(0, 20)));

        assert.strictEqual(sealed[0], 1);
        assert.lengthOf(sealed, 1 + 12 + "hunter2".length + 16);
        assert.notDeepEqual(sealed, again, "each seal has its own nonce");
        assert.strictEqual(Redacted.value(opened), "hunter2");
        assert.deepStrictEqual(
          Arr.map(refusals, (error) => error._tag === "SecretDecryptError"),
          [true, true, true, true, true],
          "table, row, scope, key name, and a shifted field boundary",
        );
        assert.strictEqual(tampered._tag, "SecretDecryptError");
        assert.strictEqual(unknownFormat._tag, "SecretDecryptError");
        assert.strictEqual(truncated._tag, "SecretDecryptError");
      }).pipe(boot(directory));
    }),
  );

  it.effect("compares keyed digests by domain and payload, across restarts", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      const elsewhere = yield* TestStore.dataDir;
      const digest = yield* Effect.gen(function* () {
        const keyRing = yield* KeyRing;
        const digest = yield* keyRing.hmac("request", "payload");
        const redacted = yield* keyRing.hmac("request", Redacted.make("payload"));
        const matches = yield* Effect.all(
          [
            keyRing.hmacMatches("request", "payload", digest),
            keyRing.hmacMatches("request", "other", digest),
            keyRing.hmacMatches("another", "payload", digest),
            keyRing.hmacMatches("request", "payload", digest.toUpperCase()),
            keyRing.hmacMatches("request", "payload", digest.slice(2)),
          ],
          { concurrency: 1 },
        );
        assert.match(digest, /^[0-9a-f]{64}$/u);
        assert.strictEqual(redacted, digest);
        assert.deepStrictEqual(matches, [true, false, false, false, false]);
        return digest;
      }).pipe(boot(directory));

      const afterRestart = yield* digestMatches(digest).pipe(boot(directory));
      const underAnotherKey = yield* digestMatches(digest).pipe(boot(elsewhere));

      assert.isTrue(afterRestart);
      assert.isFalse(underAnotherKey);
    }),
  );

  it.effect("refuses another, missing or garbled key without replacing it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* TestStore.dataDir;
      const elsewhere = yield* TestStore.dataDir;
      const secretId = yield* createSecret("TOKEN", "value").pipe(boot(directory));
      const original = yield* keyText(directory);
      yield* Effect.void.pipe(boot(elsewhere));
      const foreign = yield* keyText(elsewhere);
      const bootWith = (text: string | undefined) =>
        (text === undefined
          ? fs.remove(TestStore.keyFile(directory))
          : fs.writeFileString(TestStore.keyFile(directory), text, { mode: 0o600 })
        ).pipe(Effect.andThen(Effect.flip(Effect.void.pipe(boot(directory)))));

      const swapped = yield* bootWith(foreign);
      const swappedLeft = yield* keyText(directory);
      const missing = yield* bootWith(undefined);
      const regenerated = yield* fs.exists(TestStore.keyFile(directory));
      const garbled = yield* bootWith("not-a-key\n");
      const uppercase = yield* bootWith(original.toUpperCase());

      yield* fs.writeFileString(TestStore.keyFile(directory), original, { mode: 0o600 });
      const recovered = yield* reveal(secretId).pipe(boot(directory));

      assert.deepStrictEqual(refusedFor(swapped), ["key-mismatch"]);
      assert.include(swapped.message, "not the key the database was sealed with");
      assert.strictEqual(swappedLeft, foreign, "the foreign key is left for the operator");
      assert.deepStrictEqual(refusedFor(missing), ["key-missing"]);
      assert.include(missing.message, `there is no master.key`);
      assert.isFalse(regenerated, "no new key was made");
      assert.deepStrictEqual(refusedFor(garbled), ["key-mismatch"]);
      assert.notInclude(garbled.message, "has mode");
      assert.deepStrictEqual(refusedFor(uppercase), ["key-mismatch"]);
      assert.notInclude(uppercase.message, "has mode");
      assert.strictEqual(recovered, "value");

      // A leftover temporary hard link from an interrupted creation is cleaned up on boot.
      const stray = `${TestStore.keyFile(directory)}.deadbeef1234.tmp`;
      yield* fs.writeFileString(stray, original, { mode: 0o600 });
      yield* Effect.void.pipe(boot(directory));
      const strayExists = yield* fs.exists(stray);
      assert.isFalse(strayExists);
    }),
  );

  it.effect("refuses a key file beside a database that never recorded one", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const sealed = yield* TestStore.dataDir;
      yield* createSecret("TOKEN", "value").pipe(boot(sealed));
      const kept = yield* keyText(sealed);

      // `alloco.db` copied without its `-wal`: a fresh schema beside the old key.
      const copied = yield* TestStore.dataDir;
      yield* fs.writeFileString(TestStore.keyFile(copied), kept, { mode: 0o600 });
      const refused = yield* Effect.flip(Effect.void.pipe(boot(copied)));

      // `alloco.db` truncated to nothing by a crash.
      const truncated = yield* TestStore.dataDir;
      yield* fs.writeFile(TestStore.databaseFile(truncated), new Uint8Array(), { mode: 0o600 });
      yield* fs.writeFileString(TestStore.keyFile(truncated), kept, { mode: 0o600 });
      const emptied = yield* Effect.flip(Effect.void.pipe(boot(truncated)));

      assert.deepStrictEqual(refusedFor(refused), ["key-orphaned"]);
      assert.include(refused.message, "alloco recover doctor");
      assert.include(refused.message, "alloco recover restore-db");
      const copiedKey = yield* keyText(copied);
      const truncatedKey = yield* keyText(truncated);
      assert.strictEqual(copiedKey, kept, "the key is left for the operator");
      assert.deepStrictEqual(refusedFor(emptied), ["key-orphaned"]);
      assert.strictEqual(truncatedKey, kept);
    }),
  );

  it.effect("reads no key but the one beside the database the preflight vetted", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      const elsewhere = yield* TestStore.dataDir;
      const ring = keyRingLayer({ path: TestStore.keyFile(elsewhere) }).pipe(
        Layer.provideMerge(TestStore.database(directory)),
      );
      const built = yield* Effect.exit(Effect.void.pipe(TestStore.boot(ring)));
      assert.isTrue(Exit.hasDies(built));
    }),
  );

  it.effect("puts back a recorded key a crash left in its temporary", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* TestStore.dataDir;
      const secretId = yield* createSecret("TOKEN", "value").pipe(boot(directory));
      const original = yield* keyText(directory);
      const staged = `${TestStore.keyFile(directory)}.0123456789ab.tmp`;
      const stray = `${TestStore.keyFile(directory)}.ba9876543210.tmp`;
      yield* fs.rename(TestStore.keyFile(directory), staged);
      yield* fs.writeFileString(stray, "not-a-key\n", { mode: 0o600 });

      const recovered = yield* reveal(secretId).pipe(boot(directory));
      const files = yield* fs.readDirectory(directory);
      const restored = yield* keyText(directory);

      assert.strictEqual(recovered, "value");
      assert.strictEqual(restored, original);
      assert.deepStrictEqual(sorted(files), ["alloco.db", "master.key"]);
    }),
  );

  it.effect("refuses a staged key that is shared, a symlink, or in a shared directory", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* TestStore.dataDir;
      const secretId = yield* createSecret("TOKEN", "value").pipe(boot(directory));
      const staged = `${TestStore.keyFile(directory)}.0123456789ab.tmp`;
      yield* fs.rename(TestStore.keyFile(directory), staged);
      const restart = Effect.flip(reveal(secretId).pipe(boot(directory)));

      yield* fs.chmod(staged, 0o644);
      const shared = yield* restart;
      assert.deepStrictEqual(refusedFor(shared), ["key-staged-unsafe"]);
      assert.include(shared.message, "mode 0644");
      yield* fs.chmod(staged, 0o600);

      const elsewhere = `${yield* TestStore.dataDir}/master.key`;
      yield* fs.rename(staged, elsewhere);
      yield* fs.symlink(elsewhere, staged);
      const linked = yield* restart;
      assert.deepStrictEqual(refusedFor(linked), ["key-staged-unsafe"]);
      assert.include(linked.message, "symlink");
      yield* fs.remove(staged);
      yield* fs.rename(elsewhere, staged);

      yield* fs.chmod(directory, 0o755);
      const wideDir = yield* restart;
      yield* fs.chmod(directory, 0o700);
      assert.deepStrictEqual(refusedFor(wideDir), ["data-directory-mode"]);
      // The preflight read the database, so SQLite's log and index may sit beside it.
      const entries = yield* fs.readDirectory(directory);
      const left = Arr.filter(entries, (name) => !/-(?:wal|shm)$/u.test(name));
      assert.deepStrictEqual(sorted(left), ["alloco.db", "master.key.0123456789ab.tmp"]);

      const recovered = yield* reveal(secretId).pipe(boot(directory));
      assert.strictEqual(recovered, "value");
    }),
  );

  it.effect("refuses unsafe key-file and data-directory permissions on startup", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* TestStore.dataDir;
      yield* Effect.void.pipe(boot(directory));

      yield* fs.chmod(TestStore.keyFile(directory), 0o644);
      const wideKey = yield* Effect.flip(Effect.void.pipe(boot(directory)));
      yield* fs.chmod(TestStore.keyFile(directory), 0o600);

      yield* fs.chmod(directory, 0o755);
      const wideDir = yield* Effect.flip(Effect.void.pipe(boot(directory)));
      yield* fs.chmod(directory, 0o700);

      yield* Effect.void.pipe(boot(directory));
      assert.deepStrictEqual(refusedFor(wideKey), ["key-mode"]);
      assert.deepStrictEqual(refusedFor(wideDir), ["data-directory-mode"]);
    }),
  );

  it.effect(
    "in readOnly mode, uses the recorded key on disk without creating or recording one",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const fresh = yield* TestStore.dataDir;
        const freshRefused = yield* Effect.flip(
          Effect.void.pipe(TestStore.boot(readOnlyLayer(fresh))),
        );
        const createdKey = yield* fs.exists(TestStore.keyFile(fresh));

        const existing = yield* TestStore.dataDir;
        const sealed = yield* Effect.gen(function* () {
          const keyRing = yield* KeyRing;
          return yield* keyRing.seal(AAD, Redacted.make("value"));
        }).pipe(boot(existing));
        const opened = yield* Effect.gen(function* () {
          const keyRing = yield* KeyRing;
          const value = yield* keyRing.open(AAD, sealed);
          return Redacted.value(value);
        }).pipe(TestStore.boot(readOnlyLayer(existing)));

        const unrecorded = yield* TestStore.dataDir;
        yield* fs.copyFile(TestStore.keyFile(existing), TestStore.keyFile(unrecorded));
        const orphanRefused = yield* Effect.flip(
          Effect.void.pipe(TestStore.boot(readOnlyLayer(unrecorded))),
        );
        const stillUnrecorded = (yield* fs.exists(TestStore.databaseFile(unrecorded)))
          ? yield* recordedFingerprint(unrecorded)
          : null;

        // A crash left the key in its temporary: only a writable ring puts it back.
        const staged = `${TestStore.keyFile(existing)}.0123456789ab.tmp`;
        yield* fs.rename(TestStore.keyFile(existing), staged);
        const stagedRefused = yield* Effect.flip(
          Effect.void.pipe(TestStore.boot(readOnlyLayer(existing))),
        );
        const stagedLeft = [
          yield* fs.exists(TestStore.keyFile(existing)),
          yield* fs.exists(staged),
        ];

        assert.strictEqual(freshRefused._tag, "KeyRingCorrupt");
        assert.isFalse(createdKey);
        assert.strictEqual(opened, "value");
        assert.deepStrictEqual(refusedFor(orphanRefused), ["key-orphaned"]);
        assert.isNull(stillUnrecorded);
        assert.strictEqual(stagedRefused._tag, "KeyRingCorrupt");
        assert.deepStrictEqual(stagedLeft, [false, true], "the staged key stays where it is");
      }),
  );

  it.effect("checks a key file against a fingerprint offline", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      const elsewhere = yield* TestStore.dataDir;
      const recorded = yield* fingerprint.pipe(boot(directory));
      yield* Effect.void.pipe(boot(elsewhere));
      const nowhere = `${yield* TestStore.dataDir}/master.key`;
      const check = (path: string, expected: string | null) =>
        checkKeyFile(path, expected).pipe(
          Effect.as("ok"),
          Effect.catchTags({ KeyRingCorrupt: (error) => Effect.succeed(error._tag) }),
        );

      assert.deepStrictEqual(
        [
          yield* check(TestStore.keyFile(directory), recorded),
          yield* check(TestStore.keyFile(elsewhere), recorded),
          yield* check(nowhere, recorded),
          yield* check(nowhere, null),
          yield* check(TestStore.keyFile(directory), null),
        ],
        ["ok", "KeyRingCorrupt", "KeyRingCorrupt", "ok", "KeyRingCorrupt"],
      );
    }),
  );
});

layer(TestStore.platform, { buildPerTest: true })("store/Secrets", (it) => {
  it.effect("seals a version at rest and hands it back redacted", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      const org = yield* Ids.make("org");
      const unknownId = yield* Ids.make("scv");
      yield* Effect.gen(function* () {
        const secrets = yield* Secrets;
        const readDb = yield* ReadDb;
        const id = yield* createSecret("DB_PASSWORD", "correct horse", `org:${org}`);
        const rows = yield* readDb.read(
          SqlClient.SqlClient.use((sql) => sql`SELECT * FROM secret_version`),
        );
        const atRest = yield* encodeJson(rows);
        const opened = yield* secrets.decryptVersion(id);
        const logged = yield* encodeJson({ opened });
        yield* createSecret("DB_PASSWORD", "correct horse", `org:${org}`);
        yield* createSecret("DB_PASSWORD", "battery staple", `org:${org}`);
        const [digest, sameDigest, otherDigest] = yield* readDb
          .read(
            SqlClient.SqlClient.use((sql) => sql`SELECT digest FROM secret_version ORDER BY rowid`),
          )
          .pipe(Effect.flatMap(decodeDigests), Effect.map(Arr.map((row) => row.digest)));
        const missing = yield* Effect.flip(secrets.decryptVersion(unknownId));

        assert.match(id, /^scv_/u);
        assert.lengthOf(rows, 1);
        assert.include(atRest, digest ?? "", "the stored digest is the keyed digest of the value");
        assert.notInclude(atRest, "correct horse");
        assert.notInclude(Buffer.from(atRest, "utf8").toString("latin1"), "correct horse");
        assert.strictEqual(logged, '{"opened":"<redacted>"}');
        assert.strictEqual(Redacted.value(opened), "correct horse");
        assert.strictEqual(digest, sameDigest);
        assert.notStrictEqual(digest, otherDigest);
        assert.strictEqual(missing._tag, "SecretNotFound");
      }).pipe(boot(directory));
    }),
  );

  it.effect("keeps versions immutable and bound to their own row", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      yield* Effect.gen(function* () {
        const secrets = yield* Secrets;
        const first = yield* createSecret("TOKEN", "first");
        const second = yield* createSecret("TOKEN", "second");

        const edited = yield* TestStore.write(
          SqlClient.SqlClient.use(
            (sql) => sql`UPDATE secret_version SET key_name = 'OTHER' WHERE id = ${first}`,
          ),
        ).pipe(Effect.flip);
        const transplantedId = yield* Ids.make("scv");
        yield* TestStore.write(
          SqlClient.SqlClient.use(
            (sql) => sql`
            INSERT INTO secret_version (id, scope, key_name, envelope, digest, created_at)
            SELECT ${transplantedId}, scope, key_name, envelope, digest, created_at
            FROM secret_version WHERE id = ${second}
          `,
          ),
        );
        const transplanted = yield* Effect.flip(secrets.decryptVersion(transplantedId));
        const original = yield* reveal(second);

        assert.strictEqual(edited._tag, "StoreError");
        assert.strictEqual(transplanted._tag, "SecretDecryptError");
        assert.strictEqual(original, "second");
      }).pipe(boot(directory));
    }),
  );

  it.effect("purges only the versions nothing refers to any more", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      yield* Effect.gen(function* () {
        const secrets = yield* Secrets;
        const org = yield* Ids.make("org");
        const project = yield* Ids.make("prj");
        const unit = yield* Ids.make("unt");
        const scope: SecretScope = `org:${org}`;
        const kept = yield* Effect.all(
          {
            variable: createSecret("DB_PASSWORD", "variable", scope),
            integration: createSecret("registry", "integration", scope),
            operation: createSecret("API_KEY", "operation", scope),
            step: createSecret("API_KEY", "step", scope),
            spec: createSecret("API_KEY", "spec", scope),
          },
          { concurrency: 1 },
        );
        const dropped = yield* Effect.all(
          {
            orphan: createSecret("API_KEY", "orphan", scope),
            historicalSpec: createSecret("API_KEY", "historical spec", scope),
            finishedOperation: createSecret("API_KEY", "finished operation", scope),
          },
          { concurrency: 1 },
        );
        const env = (id: string) => encodeJson({ env: [{ key: "API_KEY", secret: id }] });
        const refs = yield* Effect.all(
          {
            operation: env(kept.operation),
            finishedOperation: env(dropped.finishedOperation),
            step: env(kept.step),
            spec: env(kept.spec),
            historicalSpec: env(dropped.historicalSpec),
          },
          { concurrency: 1 },
        );

        yield* TestStore.write(
          SqlClient.SqlClient.use((sql) =>
            Effect.gen(function* () {
              yield* TestStore.insertOrganisation(org, "acme");
              yield* sql`
              INSERT INTO project (id, organisation_id, name, subnet, created_at, updated_at)
              VALUES (${project}, ${org}, 'web', '10.42.1.0/24', 0, 0)
            `;
              yield* sql`
              INSERT INTO unit
                (id, project_id, name, kind, bridge_ip, limits_json, wanted_state, created_at, updated_at)
              VALUES (${unit}, ${project}, 'api', 'app', '10.42.1.2', '{}', 'stopped', 0, 0)
            `;
              yield* sql`
              INSERT INTO variable (id, project_id, key, kind, secret_version_id, created_at, updated_at)
              VALUES ('var_1', ${project}, 'DB_PASSWORD', 'secret', ${kept.variable}, 0, 0)
            `;
              yield* sql`
              INSERT INTO integration
                (id, organisation_id, name, kind, address, username, credential_secret_version_id,
                  created_at, updated_at)
              VALUES ('int_1', ${org}, 'registry', 'registry', 'ghcr.io', 'bot', ${kept.integration},
                0, 0)
            `;
              yield* sql`
              INSERT INTO operation
                (id, kind, actor, state, scope, input_json, created_at, finished_at)
              VALUES
                ('op_running', 'apply', 'per_1', 'running', 'node', ${refs.operation}, 0, NULL),
                ('op_done', 'apply', 'per_1', 'done', 'node', ${refs.finishedOperation}, 0, 1)
            `;
              yield* sql`
              INSERT INTO operation_step (operation_id, idx, tag, state, checkpoint_json)
              VALUES ('op_running', 0, 'create', 'running', ${refs.step})
            `;
              yield* sql`
              INSERT INTO effective_spec
                (id, unit_id, image_ref, image_digest, spec_json, hash, created_at)
              VALUES
                ('spc_1', ${unit}, 'paper', 'sha256:0', ${refs.spec}, 'h', 0),
                ('spc_0', ${unit}, 'paper', 'sha256:0', ${refs.historicalSpec}, 'h0', 0)
            `;
              // Only the spec the unit runs or is meant to run keeps its secrets alive.
              yield* sql`UPDATE unit SET desired_spec_id = 'spc_1' WHERE id = ${unit}`;
            }),
          ),
        );

        const early = yield* secrets.purgeUnreferenced;
        assert.deepStrictEqual(early, [], "a version sealed within the day stays");
        yield* TestClock.adjust("25 hours");
        // Sealed by a write that has yet to commit what names it.
        const inFlight = yield* createSecret("API_KEY", "in flight", scope);
        const purged = yield* secrets.purgeUnreferenced;
        const left = yield* secretIds;
        const purgedAgain = yield* secrets.purgeUnreferenced;
        assert.deepStrictEqual(sorted(purged), sorted(Record.values(dropped)));
        assert.deepStrictEqual(left, sorted([...Record.values(kept), inFlight]));
        assert.deepStrictEqual(purgedAgain, []);

        yield* TestStore.write(
          SqlClient.SqlClient.use((sql) => sql`DELETE FROM variable WHERE id = 'var_1'`),
        );
        const purgedLater = yield* secrets.purgeUnreferenced;
        const gone = yield* Effect.flip(secrets.decryptVersion(kept.variable));
        const stillThere = yield* reveal(kept.spec);
        assert.deepStrictEqual(sorted(purgedLater), [kept.variable]);
        assert.strictEqual(gone._tag, "SecretNotFound");
        assert.strictEqual(stillThere, "spec");
      }).pipe(boot(directory));
    }),
  );
});
