import { Access, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";

import { Authorizer } from "#access/Authorizer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Conflict } from "#store/StoreErrors.ts";

import { makeBackupDownloads } from "./BackupDownloads.ts";
import { claimDeletion } from "./BackupRecords.ts";
import { makeBackupRequests } from "./BackupRequests.ts";
import { Row, recordOf, selectRows, rowOf, sweptRows } from "./BackupRows.ts";
import { scratchRootOf } from "./BackupScratch.ts";
import { makeBackupSweeps } from "./BackupSweeps.ts";
import { DEFAULT_BACKUPS_DIR, resolver } from "./BackupTargets.ts";
import { makeBackupUploads } from "./BackupUploads.ts";
import { deleter } from "./StoredBackups.ts";

type Shape = Effect.Success<ReturnType<typeof make>>;

export class Backups extends Context.Service<Backups, Shape>()("alloco/backups/Backups") {}

export interface Options {
  /** alloco's own pinned image, used to run the contained worker for backups and restores. */
  readonly workerImage: string;
  readonly backupsDir?: string;
  /** The volumes directory; backup copies are staged in scratch space beside it. */
  readonly volumesDir?: string;
}

const make = Effect.fn("Backups.make")(function* (options: Options) {
  const authorizer = yield* Authorizer;
  const commits = yield* CommitCoordinator;
  const resolve = yield* resolver;
  const deletion = yield* deleter;
  const backupsDir = options.backupsDir ?? DEFAULT_BACKUPS_DIR;
  const scratchRoot = scratchRootOf(options.volumesDir);
  const readDb = yield* ReadDb;
  const unfinished = yield* readDb.read(
    sweptRows((sql) => sql`b.kind = 'uploaded' AND b.state = 'running'`),
  );
  yield* Effect.forEach(
    unfinished,
    (row) =>
      deletion
        .finish(commits.commit, row, row.organisation_id, backupsDir)
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning("an unfinished upload could not be removed", error).pipe(
              Effect.annotateLogs({ backup: row.id }),
            ),
          ),
        ),
    { concurrency: 1, discard: true },
  ).pipe(Effect.withSpan("Backups.dropUnfinishedUploads"));

  const { admitted, backupChecks, restoreChecks, backup, scheduled, restore } =
    yield* makeBackupRequests({ scratchRoot, backupsDir, options });
  const { owned, download } = yield* makeBackupDownloads({ resolve, backupsDir });
  const upload = yield* makeBackupUploads({ backupsDir, admitted });
  const { expireFailed, settle, finishDeletions, checkArchives } = yield* makeBackupSweeps({
    deletion,
    backupsDir,
    resolve,
  });

  /** A project's backups that the caller reaches, through the project or through their volumes. */
  const list = (principal: Principal, project: Ids.ProjectId) =>
    authorizer.read(principal, (viewer) =>
      Effect.gen(function* () {
        const scope = Access.projectScope(project);
        yield* viewer.reached(scope);
        const rows = yield* selectRows((sql) => sql`project_id = ${project}`).pipe(Rows.all(Row));
        const whole = yield* viewer.decide({ action: "backup.list", targets: { scope } });
        if (whole.status === "allow") return Arr.map(rows, recordOf);
        // All of a volume's backups are reached alike, so one of each decides for the rest.
        const firsts = Arr.dedupeWith(rows, (left, right) => left.volume_id === right.volume_id);
        const reached = yield* Effect.filter(firsts, (row) =>
          Effect.map(
            viewer.decide({ action: "backup.list", targets: { scope, resource: row.id } }),
            (decision) => decision.status === "allow",
          ),
        );
        const volumes = new Set(Arr.map(reached, (row) => row.volume_id));
        return Arr.filterMap(rows, (row) =>
          volumes.has(row.volume_id) ? Result.succeed(recordOf(row)) : Result.failVoid,
        );
      }),
    );

  const get = (principal: Principal, backup: Ids.BackupId) =>
    authorizer.read(principal, (viewer) =>
      Effect.gen(function* () {
        const row = yield* rowOf(backup);
        yield* viewer.require("backup.list", {
          scope: Access.projectScope(row.project_id),
          resource: backup,
        });
        return recordOf(row);
      }),
    );

  /** Claim the deletion before removing bytes. A failed removal stays `deleting` for the sweep. */
  const remove = Effect.fn("Backups.delete")(function* (
    principal: Principal,
    backup: Ids.BackupId,
  ) {
    const { row, org } = yield* owned(backup);
    yield* authorizer.run(
      principal,
      "backup.delete",
      { scope: Access.projectScope(row.project_id), resource: backup },
      Effect.fn("Backups.claimBody")(function* (proof) {
        const current = yield* rowOf(proof.targets.resource);
        if (current.state === "running") {
          return yield* Conflict.make({
            code: "backup_in_use",
            detail: "This backup is still being made; delete it once it is done or failed.",
          });
        }
        const now = yield* Clock.currentTimeMillis;
        const claimed = yield* claimDeletion(current, now);
        if (!claimed.result) {
          const protectedCopy = yield* ReadSql.use((sql) =>
            sql`
              SELECT count(*) AS count FROM volume
              WHERE restore_safety_id = ${current.id} AND interrupted_write IS NOT NULL AND deleted_at IS NULL
            `.pipe(Rows.count),
          );
          return yield* Conflict.make({
            code: "backup_in_use",
            detail:
              protectedCopy > 0
                ? "This backup protects a volume whose restore stopped halfway. Restore it or keep the current files first."
                : "An operation is using this backup. Try again when it finishes.",
          });
        }
        return { result: undefined, events: claimed.events };
      }),
    );
    yield* deletion.finish(commits.commit, row, org, backupsDir);
  });

  return {
    upload,
    list,
    get,
    backupChecks,
    restoreChecks,
    delete: remove,
    download,
    backup,
    scheduled,
    expireFailed,
    restore,
    settle,
    finishDeletions,
    checkArchives,
  } as const;
});

/** Requires the operation runner, whose registry must include the backup steps. */
export const layer = (options: Options) => Layer.effect(Backups, make(options));
