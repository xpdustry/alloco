import { type Events, Ids } from "@alloco/contract";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { SqlError } from "effect/sql";

import type { CommitFailure } from "#store/Commit.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import type { Tx } from "#store/WriteSql.ts";

import {
  BackupKind,
  BackupState,
  claimDeletion,
  forgetBackup,
  restoringFrom,
} from "./BackupRecords.ts";
import { resolver, StoredDestination } from "./BackupTargets.ts";
import { BackupStore } from "./store/BackupStore.ts";

export const BackupRow = Schema.Struct({
  id: Ids.BackupId,
  project_id: Ids.ProjectId,
  kind: BackupKind,
  state: BackupState,
  object_key: Schema.String,
  destination_json: Schema.fromJsonString(StoredDestination),
  size_bytes: Schema.NullOr(Schema.Int),
  sha256: Schema.NullOr(Schema.String),
  unsaved: Schema.Literals([0, 1]),
  seq: Schema.Int,
  created_at: Schema.Int,
});

type BackupRow = typeof BackupRow.Type;

const BACKUP_COLUMNS = `id, project_id, kind, state, object_key, destination_json, size_bytes, sha256,
  unsaved, seq, created_at`;

export const encodeDestination = Schema.encodeEffect(Schema.fromJsonString(StoredDestination));

export const readBackup = (id: Ids.BackupId) =>
  ReadSql.use((sql) =>
    sql`SELECT ${sql.literal(BACKUP_COLUMNS)} FROM backup WHERE id = ${id}`.pipe(
      Rows.oneOption(BackupRow),
    ),
  );

/**
 * The backups of one volume under one policy, as candidates for pruning. Backups read by an
 * unfinished restore are excluded, so they are kept in addition to what the policy keeps.
 */
export const backupsOfPolicy = (volume: Ids.VolumeId, policy: Ids.BackupPolicyId) =>
  ReadSql.use((sql) =>
    sql`
    SELECT ${sql.literal(BACKUP_COLUMNS)} FROM backup
    WHERE backup_policy_id = ${policy} AND volume_id = ${volume}
      AND NOT ${restoringFrom(sql, sql`backup.id`)}
  `.pipe(Rows.all(BackupRow)),
  );

/** A commit function: the coordinator's or a step's. Either works for a deletion. */
type Commit = <A>(
  body: Effect.Effect<
    { readonly result: A; readonly events?: ReadonlyArray<Events.EventDraft> | undefined },
    SqlError.SqlError,
    Tx
  >,
) => Effect.Effect<A, CommitFailure>;

/**
 * Deletes one backup: claim, remove the archive, delete the record, each committed with `commit`.
 * Returns `false` if a restore reads it or it is still being created. A failure after the claim
 * leaves it `deleting` for the next sweep (removing an already-missing archive succeeds).
 */
export const deleter = Effect.gen(function* () {
  const store = yield* BackupStore;
  const resolve = yield* resolver;
  const finish = Effect.fn("BackupSteps.finishDelete")(function* (
    commit: Commit,
    row: DeletedRow,
    org: Ids.OrgId,
    backupsDir: string,
  ) {
    const destination = yield* resolve(row.destination_json, org, backupsDir);
    yield* store.remove(destination, row.object_key);
    yield* commit(Effect.flatMap(Clock.currentTimeMillis, (now) => forgetBackup(row, now)));
  });
  const remove = Effect.fn("BackupSteps.delete")(function* (
    commit: Commit,
    row: DeletedRow,
    org: Ids.OrgId,
    backupsDir: string,
  ) {
    const claimed = yield* commit(
      Effect.flatMap(Clock.currentTimeMillis, (now) => claimDeletion(row, now)),
    );
    if (!claimed) return false;
    yield* finish(commit, row, org, backupsDir);
    return true;
  });
  return { remove, finish };
});

type DeletedRow = Pick<BackupRow, "id" | "project_id" | "object_key" | "destination_json">;
