import { Ids } from "@alloco/contract";
import { assert } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { SqlClient } from "effect/sql";

import * as Offline from "#store/Offline.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteDb } from "#store/WriteDb.ts";

import * as BackupManifests from "./BackupManifests.ts";
import { sha256Of } from "./UpdateParts.ts";

export const USERNAME = "ada";
export const PERSON_ID = "per_00000000000000000000000001";
const NOW = 1_700_000_000_000;

export const withDatabase = <A, E>(
  dataDir: string,
  effect: Effect.Effect<A, E, SqlClient.SqlClient>,
) =>
  TestStore.boot(TestStore.layer(dataDir))(
    Effect.flatMap(WriteDb, (writeDb) =>
      Effect.provideService(effect, SqlClient.SqlClient, writeDb.sql),
    ),
  );

export const sessionsOpen = (dataDir: string) =>
  withDatabase(
    dataDir,
    SqlClient.SqlClient.use((sql) =>
      sql<{ readonly count: number }>`
      SELECT count(*) AS count FROM sessions WHERE revoked_at IS NULL
    `.pipe(Effect.map(([row]) => row?.count ?? 0)),
    ),
  );

export const yields = Effect.fn("TestRecovery.yields")(function* <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  expected: A,
) {
  const actual = yield* effect;
  assert.deepStrictEqual(actual, expected);
});

export const seeded = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dataDir = yield* TestStore.dataDir;
  yield* withDatabase(
    dataDir,
    SqlClient.SqlClient.use((sql) =>
      Effect.gen(function* () {
        yield* sql`
        INSERT INTO persons (id, username, password_hash, node_admin, created_at, updated_at, disabled_at)
        VALUES (${PERSON_ID}, ${USERNAME}, 'not-a-hash', 1, ${NOW}, ${NOW}, ${NOW})
      `;
        for (const n of [1, 2]) {
          yield* sql`
          INSERT INTO sessions (id, person_id, secret_hash, created_at, last_seen_at, expires_at)
          VALUES (${`ses_${n}`}, ${PERSON_ID}, ${`hash-${n}`}, ${NOW}, ${NOW}, ${NOW * 2})
        `;
        }
      }),
    ),
  );
  const backupsDir = `${dataDir}/system-backups`;
  yield* fs.makeDirectory(backupsDir);
  const backupId = yield* Ids.make("sbk");
  yield* Offline.checkpoint(`${dataDir}/alloco.db`);
  yield* fs.copyFile(`${dataDir}/alloco.db`, `${backupsDir}/${backupId}.db`);
  const sha256 = yield* sha256Of(`${backupsDir}/${backupId}.db`);
  const manifest = yield* BackupManifests.encode({
    id: backupId,
    kind: "manual",
    createdAt: NOW,
    sizeBytes: Number((yield* fs.stat(`${backupsDir}/${backupId}.db`)).size),
    sha256,
    object: `${backupId}.db`,
  });
  yield* fs.writeFileString(`${backupsDir}/${backupId}.json`, manifest);
  return { dataDir, backupsDir, backupId, backupSha256: sha256 };
});
