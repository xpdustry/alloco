import { Ids, Access } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import type { Check } from "#access/AccessPolicy.ts";
import { Authorizer } from "#access/Authorizer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { NotFound, Conflict } from "#store/StoreErrors.ts";

import { rowOf, OrgRow } from "./BackupRows.ts";
import type { resolver } from "./BackupTargets.ts";
import { digester } from "./store/BackupDestination.ts";
import { BackupStore } from "./store/BackupStore.ts";
import { BackupCorrupt } from "./store/BackupStoreErrors.ts";

interface BackupDownloadsDependencies {
  readonly resolve: Effect.Success<typeof resolver>;
  readonly backupsDir: string;
}

export const makeBackupDownloads = Effect.fnUntraced(function* ({
  resolve,
  backupsDir,
}: BackupDownloadsDependencies) {
  const readDb = yield* ReadDb;
  const authorizer = yield* Authorizer;
  const store = yield* BackupStore;

  const owned = (backup: Ids.BackupId) =>
    readDb.read(
      ReadSql.use((sql) =>
        Effect.gen(function* () {
          const row = yield* rowOf(backup);
          const [project] = yield* sql`
          SELECT organisation_id FROM project WHERE id = ${row.project_id}
        `.pipe(Rows.all(OrgRow));
          if (project === undefined) return yield* NotFound.make({ resource: backup });
          return { row, org: project.organisation_id };
        }),
      ),
    );

  const download = Effect.fn("Backups.download")(function* (
    principal: Principal,
    backup: Ids.BackupId,
  ) {
    const { row, org } = yield* owned(backup);
    const scope = Access.projectScope(row.project_id);
    // The archive goes to the caller in plaintext, so its managed files take `secret.reveal`
    // too. Both are decided at once: a link that adds one to a token is no use without the other.
    yield* authorizer.read(principal, (viewer) =>
      viewer.requireAll([
        { action: "backup.download", targets: { scope, resource: backup } },
        ...(row.managed_files === 1
          ? [{ action: "secret.reveal", targets: { scope } } satisfies Check]
          : []),
      ]),
    );
    if (row.kind === "uploaded") {
      return yield* Conflict.make({
        code: "backup_unavailable",
        detail: "An uploaded archive does not download: it is what was sent to restore.",
      });
    }
    if (
      row.state !== "done" ||
      row.sha256 === null ||
      row.size_bytes === null ||
      row.format === null
    ) {
      return yield* Conflict.make({
        code: "backup_unavailable",
        detail: "Only a finished backup downloads.",
      });
    }
    const destination = yield* resolve(row.destination_json, org, backupsDir);
    const found = yield* store.head(destination, row.object_key);
    if (Option.isNone(found)) {
      return yield* Conflict.make({
        code: "backup_unavailable",
        detail: "The backup's archive is no longer in its destination.",
      });
    }
    const sha256 = row.sha256;
    const sizeBytes = row.size_bytes;
    const digest = digester();
    // Verified after the last byte is sent: a corrupt archive ends the download with an error.
    const checked = Stream.fromEffectDrain(
      Effect.suspend(() => {
        const read = digest.finish();
        return read.sha256 === sha256 && read.bytes === sizeBytes
          ? Effect.void
          : BackupCorrupt.make({
              key: row.object_key,
              expected: `${sizeBytes} bytes, sha256 ${sha256}`,
              actual: `${read.bytes} bytes, sha256 ${read.sha256}`,
            });
      }),
    );
    const bytes = store.get(destination, row.object_key).pipe(
      Stream.tap((chunk) => Effect.sync(() => digest.update(chunk))),
      Stream.concat(checked),
    );
    return { format: row.format, sizeBytes, sha256, bytes };
  });

  return { owned, download };
});
