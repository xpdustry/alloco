import { Backups as Wire, type Events, Ids } from "@alloco/contract";
import { resourceDeleted } from "@alloco/core/events/EventDrafts.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { SqlError, Statement } from "effect/sql";
import * as Struct from "effect/Struct";

import { volumeChanged, workScopeOf } from "#storage/VolumeRows.ts";
import type { CommitFailure } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { type Query, ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Secrets } from "#store/Secrets.ts";
import { Invalid, NotFound } from "#store/StoreErrors.ts";
import { type Tx, WriteSql } from "#store/WriteSql.ts";

import type { Destination } from "./store/BackupDestination.ts";
import { BackupStore } from "./store/BackupStore.ts";

export type BackupKind = typeof Wire.BackupKind.Type;
type BackupState = typeof Wire.BackupState.Type;
export type StoredDestination = Wire.BackupDestination;

const DestinationJson = Schema.fromJsonString(Wire.BackupDestination);
const encodeJson = Schema.encodeEffect(DestinationJson);
export const encodeDestination = (destination: StoredDestination) =>
  Effect.orDie(encodeJson(destination));

export const NODE_LOCAL: StoredDestination = { kind: "local" };
export const DEFAULT_BACKUPS_DIR = "/srv/alloco/backups";

const BackupRow = Schema.Struct({
  ...Struct.omit(Wire.Backup.fields, ["volume"]),
  destination: DestinationJson,
  includesManagedFiles: Schema.BooleanFromBit,
  saveUnconfirmed: Schema.BooleanFromBit,
  createdAt: Schema.DateTimeUtcFromMillis,
  finishedAt: Schema.NullOr(Schema.DateTimeUtcFromMillis),
  expiresAt: Schema.NullOr(Schema.DateTimeUtcFromMillis),
  organisationId: Ids.OrgId,
  volumeId: Ids.VolumeId,
  volumeName: Schema.String,
  objectKey: Schema.String,
  seq: Schema.Int,
  pinned: Schema.Int,
});
export type BackupRow = typeof BackupRow.Type;

export const recordOf = (row: BackupRow): Wire.Backup => ({
  ...Struct.omit(row, ["organisationId", "volumeId", "volumeName", "objectKey", "seq", "pinned"]),
  volume: { id: row.volumeId, name: row.volumeName },
});

/**
 * Whether an unfinished restore reads the backup, or it is what a volume was before a restore that
 * may have cut it short. Nothing deletes a pinned backup until the restore, or a person, is done.
 */
export const pinned = (sql: Query, backup: Statement.Fragment) => sql`
  EXISTS (
    SELECT 1 FROM operation WHERE finished_at IS NULL AND source_backup_id = ${backup}
    UNION ALL
    SELECT 1 FROM volume WHERE restore_safety_id = ${backup} AND deleted_at IS NULL
    UNION ALL
    SELECT 1 FROM operation_step s JOIN operation o ON o.id = s.operation_id
    WHERE o.finished_at IS NULL AND s.checkpoint_json ->> '$.input.kind' = 'safety'
      AND s.checkpoint_json ->> '$.input.backupId' = ${backup}
  )
`;

/** Newest first. `where` filters on the `b` alias. */
export const selectBackups = (where: (sql: Query) => Statement.Fragment) =>
  ReadSql.use((sql) =>
    sql`
      SELECT b.id, b.project_id AS "projectId", j.organisation_id AS "organisationId",
        b.backup_policy_id AS "policyId", b.kind, b.volume_id AS "volumeId",
        b.volume_name AS "volumeName", b.destination_json AS destination,
        b.object_key AS "objectKey", b.state, b.size_bytes AS "sizeBytes", b.sha256, b.format,
        b.managed_files AS "includesManagedFiles", b.unsaved AS "saveUnconfirmed", b.seq,
        b.created_at AS "createdAt", b.finished_at AS "finishedAt", b.expires_at AS "expiresAt",
        ${pinned(sql, sql`b.id`)} AS pinned
      FROM backup b JOIN project j ON j.id = b.project_id
      WHERE ${where(sql)} ORDER BY b.seq DESC
    `.pipe(Rows.all(BackupRow)),
  );

export const fetchBackup = (id: Ids.BackupId) =>
  Effect.flatMap(
    selectBackups((sql) => sql`b.id = ${id}`),
    Rows.firstOr(() => NotFound.make({ resource: id })),
  );

export const backupsHolding = (volume: Ids.VolumeId) =>
  selectBackups((sql) => sql`b.volume_id = ${volume}`);

/**
 * Where a bucket has a backup's archive. The random part keeps it apart from a key that another
 * node sharing the bucket, or this one before a rollback, made for the same IDs.
 */
export const backupKeyOf = (volume: Ids.VolumeId, backup: Ids.BackupId) =>
  Effect.map(Ids.nonce, (nonce) => `${volume}/${backup}.${nonce}.tar.zst`);

const isVolumeId = Schema.is(Ids.VolumeId);
const isBackupId = Schema.is(Ids.BackupId);

/** Whether `backupKeyOf` made `key`. A bucket may also have what is not alloco's. */
export const isBackupKey = (key: string) => {
  const [, volume, backup] = /^([^/]+)\/([^/.]+)\.[^/.]+\.tar\.zst$/u.exec(key) ?? [];
  return isVolumeId(volume) && isBackupId(backup);
};

const SeqRow = Schema.Struct({ seq: Schema.Int });

/** A backup's place among the copies: taken as its copy ends, so a slow upload changes nothing. */
export const takeCaptureSeq = WriteSql.use((sql) =>
  sql`UPDATE installation SET backup_seq = backup_seq + 1 RETURNING backup_seq AS seq`.pipe(
    Rows.one(SeqRow),
    Effect.map(({ seq }) => seq),
  ),
);

type Named = Pick<BackupRow, "id" | "projectId" | "volumeId">;

/** Filed where the work on its volume is, so the volume's one server hears of it. */
export const backupChanged = (
  backup: Named,
  state: BackupState,
  sizeBytes: number | null,
  now: number,
) =>
  Effect.map(workScopeOf(backup.volumeId, backup.projectId), (scope): Events.EventDraft => ({
    type: "backup.changed",
    at: DateTime.makeUnsafe(now),
    scope,
    resourceId: backup.id,
    revision: null,
    data: { state, sizeBytes },
  }));

const PinningRow = Schema.Struct({ id: Ids.VolumeId, revision: Schema.Int });

/** A volume says whether its safety backup is there, so losing or finding the archive changes it. */
export const archiveChanged = Effect.fnUntraced(function* (
  row: BackupRow,
  state: "done" | "missing",
  now: number,
) {
  const sql = yield* ReadSql;
  const pinning = yield* sql`
    SELECT id, revision FROM volume
    WHERE restore_safety_id = ${row.id} AND interrupted_write IS NOT NULL AND deleted_at IS NULL
  `.pipe(Rows.all(PinningRow));
  return [
    yield* backupChanged(row, state, row.sizeBytes, now),
    ...Arr.map(pinning, ({ id, revision }) => volumeChanged(row.projectId, id, revision, now)),
  ];
});

/** Marks the backup `deleting`, unless it is still being made or pinned. */
export const claimDeletion = Effect.fnUntraced(function* (backup: Named, now: number) {
  const sql = yield* WriteSql;
  const claimed = yield* sql`
    UPDATE backup SET state = 'deleting'
    WHERE id = ${backup.id} AND state <> 'running' AND NOT ${pinned(sql, sql`backup.id`)}
    RETURNING id
  `;
  return claimed.length === 0
    ? { result: false, events: [] }
    : { result: true, events: [yield* backupChanged(backup, "deleting", null, now)] };
});

/** A commit function: the coordinator's or a step's. */
type Commit = <A>(
  body: Effect.Effect<
    { readonly result: A; readonly events?: ReadonlyArray<Events.EventDraft> | undefined },
    SqlError.SqlError,
    Tx
  >,
) => Effect.Effect<A, CommitFailure>;

const IntegrationRow = Schema.Struct({
  address: Schema.String,
  accessKeyId: Schema.NullOr(Schema.String),
  secret: Schema.NullOr(Ids.SecretVersionId),
});

export const integrationOf = (org: Ids.OrgId, id: Ids.IntegrationId) =>
  ReadSql.use((sql) =>
    sql`
      SELECT address, access_key_id AS "accessKeyId", credential_secret_version_id AS secret
      FROM integration WHERE id = ${id} AND organisation_id = ${org} AND kind = 's3'
    `.pipe(Rows.oneOption(IntegrationRow)),
  );

/** Where archives are, and how they go. */
export const makeArchives = Effect.fnUntraced(function* (backupsDir: string) {
  const readDb = yield* ReadDb;
  const secrets = yield* Secrets;
  const store = yield* BackupStore;

  const resolve = Effect.fn("Backups.resolve")(function* (
    stored: StoredDestination,
    org: Ids.OrgId,
  ) {
    if (stored.kind === "local") {
      const local: Destination = { kind: "local", root: backupsDir };
      return local;
    }
    const found = yield* readDb.read(integrationOf(org, stored.integrationId));
    const row = Option.getOrNull(found);
    if (row === null || row.accessKeyId === null || row.secret === null) {
      return yield* Invalid.make({
        code: "invalid_backup_policy",
        detail: "The backup destination's S3 integration is gone or has no credential.",
      });
    }
    const bucket: Destination = {
      kind: "s3",
      endpoint: row.address,
      region: stored.region,
      bucket: stored.bucket,
      prefix: stored.prefix,
      credentials: {
        accessKeyId: row.accessKeyId,
        secretAccessKey: yield* secrets.decryptVersion(row.secret),
      },
    };
    return bucket;
  });

  /** Removes a claimed backup: its archive, then its record. A failure leaves it for the sweep. */
  const finishDeletion = Effect.fn("Backups.finishDeletion")(function* (
    commit: Commit,
    row: BackupRow,
  ) {
    const destination = yield* resolve(row.destination, row.organisationId);
    yield* store.remove(destination, row.objectKey);
    yield* commit(
      Effect.gen(function* () {
        const sql = yield* WriteSql;
        const { id: resourceId, volumeId, projectId } = row;
        const scope = yield* workScopeOf(volumeId, projectId);
        const now = yield* Clock.currentTimeMillis;
        yield* sql`DELETE FROM backup WHERE id = ${resourceId}`;
        return {
          result: undefined,
          events: [resourceDeleted({ scope, resourceId, now, volumeId })],
        };
      }),
    );
  });

  const remove = Effect.fnUntraced(function* (commit: Commit, row: BackupRow) {
    const claimed = yield* commit(
      Effect.flatMap(Clock.currentTimeMillis, (now) => claimDeletion(row, now)),
    );
    if (claimed) yield* finishDeletion(commit, row);
    return claimed;
  });

  return { resolve, finishDeletion, remove };
});
export type Archives = Effect.Success<ReturnType<typeof makeArchives>>;
