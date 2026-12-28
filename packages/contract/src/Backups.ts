import { HttpApiSchema } from "effect/http-api";
import * as Schema from "effect/Schema";

import { cursorList, cursorSnapshot } from "./Events.ts";
import * as Ids from "./Ids.ts";
import { Name, Revision, listingChoices } from "./Scalars.ts";

/** Backup retention limits outside a policy's scheduled tiers. */
export const Retention = {
  SAFETY_BACKUPS_KEPT: 3,
  FAILED_BACKUP_DAYS: 30,
  MANUAL_BACKUPS_MAX: 50,
  EXPORT_KEPT_HOURS: 24,
  isTransfer: (kind: string) => kind === "export" || kind === "uploaded",
  UPLOAD_KEPT_HOURS: 24,
  UPLOAD_MAX_BYTES: 64 * 1024 * 1024 * 1024,
} as const;

const {
  EXPORT_KEPT_HOURS,
  FAILED_BACKUP_DAYS,
  MANUAL_BACKUPS_MAX,
  SAFETY_BACKUPS_KEPT,
  UPLOAD_KEPT_HOURS,
  UPLOAD_MAX_BYTES,
} = Retention;

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const BackupTiers = Schema.Struct({
  last: Schema.optionalKey(Count),
  hourly: Schema.optionalKey(Count),
  daily: Schema.optionalKey(Count),
  weekly: Schema.optionalKey(Count),
  monthly: Schema.optionalKey(Count),
}).annotate({
  identifier: "BackupTiers",
  description:
    "Retention counts per tier for scheduled backups: the most recent `last` backups, plus the latest backup in each hour, day, week, and month. The newest backup for which every server confirmed its save is always kept too.",
});
export type BackupTiers = typeof BackupTiers.Type;

export const SCHEDULING_TIERS = ["hourly", "daily", "weekly", "monthly"] as const;

/** Whether these tiers ever start a backup. `last` only keeps backups that another tier started. */
export const schedules = (tiers: BackupTiers) =>
  SCHEDULING_TIERS.some((tier) => (tiers[tier] ?? 0) > 0);

const TIERS_TO_SAVE = BackupTiers.annotate({
  description:
    "Retention counts per tier. At least one of `hourly`, `daily`, `weekly` or `monthly` must be above 0. `last` only keeps backups; it never schedules one.",
});

/** What a backup or an export does to the servers that write to its volume. */
export const PAUSES =
  "Servers that write to the volume pause while it is copied, for 20 seconds at most, then resume. If Alloco itself is killed during a pause, they resume as soon as it starts again. A server whose recipe sets `lifecycle.save` saves first. For any other, the copy holds what it last saved by itself. A volume over 256 MiB that the node cannot snapshot is only copied once those servers are stopped. All servers that write to a shared volume pause together. Each volume is copied on its own, so keep a database and its log on the same volume.";

export const BackupDestination = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("local") }),
  Schema.Struct({
    kind: Schema.Literal("s3"),
    integrationId: Ids.IntegrationId,
    bucket: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)),
    region: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
    prefix: Schema.String.check(Schema.isMaxLength(512)),
  }),
])
  .annotate({
    identifier: "BackupDestination",
    description:
      "`local` stores backups in the node's backup directory. `s3` stores backups in a bucket accessed through an S3 integration owned by the same organisation.",
  })
  .pipe(listingChoices);
export type BackupDestination = typeof BackupDestination.Type;

export const BackupPolicy = Schema.Struct({
  id: Ids.BackupPolicyId,
  organisationId: Ids.OrgId,
  name: Name,
  tiers: BackupTiers,
  destination: BackupDestination,
  revision: Revision,
  createdAt: Schema.DateTimeUtcFromString,
}).annotate({ identifier: "BackupPolicy" });
export type BackupPolicy = typeof BackupPolicy.Type;

export const BackupPolicyCreate = Schema.Struct({
  name: Name,
  tiers: TIERS_TO_SAVE,
  destination: BackupDestination,
}).annotate({ identifier: "BackupPolicyCreate" });
export type BackupPolicyCreate = typeof BackupPolicyCreate.Type;

export const BackupPolicyUpdate = Schema.Struct({
  name: Schema.optionalKey(Name),
  tiers: Schema.optionalKey(TIERS_TO_SAVE),
  destination: Schema.optionalKey(BackupDestination),
  revision: Revision,
}).annotate({ identifier: "BackupPolicyUpdate" });
export type BackupPolicyUpdate = typeof BackupPolicyUpdate.Type;

export const BackupPolicyList = cursorList("BackupPolicyList", "policies", BackupPolicy);

export const BackupKind = Schema.Literals([
  "scheduled",
  "manual",
  "safety",
  "export",
  "uploaded",
]).annotate({
  identifier: "BackupKind",
  description: `\`scheduled\` backups follow their policy retention tiers. \`safety\` backups are created automatically before restores (up to ${SAFETY_BACKUPS_KEPT} kept per volume). \`manual\` backups stay until deleted (up to ${MANUAL_BACKUPS_MAX} per volume). Failed backups are kept for ${FAILED_BACKUP_DAYS} days. \`export\` and \`uploaded\` are temporary transfers that expire at \`expiresAt\`: exports omit managed files and expire after ${EXPORT_KEPT_HOURS} hours (only the latest is kept per volume); uploads expire after ${UPLOAD_KEPT_HOURS} hours or once restored.`,
});

export const ArchiveFormat = Schema.Literals([
  "tar",
  "tar.gz",
  "tar.bz2",
  "tar.xz",
  "tar.zst",
  "zip",
])
  .annotate({
    identifier: "ArchiveFormat",
    description:
      "Stored archive format. Alloco creates `tar.zst` archives (older backups may be `tar`). Uploaded archives are detected from their magic bytes and are `null` while uploading.",
  })
  .pipe(listingChoices);
export type ArchiveFormat = typeof ArchiveFormat.Type;

export const BackupState = Schema.Literals([
  "running",
  "done",
  "failed",
  "deleting",
  "missing",
]).annotate({
  identifier: "BackupState",
  description:
    "Backup lifecycle state. Only `done` backups can be restored. `deleting` means deletion is in progress. `missing` means the archive file is absent from its destination and the record remains listed until deleted.",
});

export const BackupVolume = Schema.Struct({ id: Ids.VolumeId, name: Schema.String }).annotate({
  identifier: "BackupVolume",
  description: "Volume ID and name at backup time. The volume may have been deleted since.",
});

export const Backup = Schema.Struct({
  id: Ids.BackupId,
  projectId: Ids.ProjectId,
  policyId: Schema.NullOr(Ids.BackupPolicyId),
  kind: BackupKind,
  volume: BackupVolume,
  destination: BackupDestination,
  state: BackupState,
  sizeBytes: Schema.NullOr(Count),
  sha256: Schema.NullOr(Schema.String),
  includesManagedFiles: Schema.Boolean.annotate({
    description:
      "Includes managed files, which may contain secret values. Restoring and downloading require `secrets.manage` on the project.",
  }),
  saveUnconfirmed: Schema.Boolean.annotate({
    description:
      "A running server did not confirm that it saved before the copy. The backup holds what was on disk.",
  }),
  format: Schema.NullOr(ArchiveFormat),
  createdAt: Schema.DateTimeUtcFromString,
  finishedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  expiresAt: Schema.NullOr(
    Schema.DateTimeUtcFromString.annotate({
      description:
        "Expiration timestamp for `export` and `uploaded` transfers; `null` for standard backups.",
    }),
  ),
}).annotate({
  identifier: "Backup",
  description:
    "Project-scoped backup record. Persists even after its source server or volume is deleted.",
});
export type Backup = typeof Backup.Type;

export const BackupList = cursorList("BackupList", "backups", Backup);

export const BackupSnapshot = cursorSnapshot("BackupSnapshot", "backup", Backup);

export const RestoreRequest = Schema.Struct({
  keepStopped: Schema.optionalKey(Schema.Boolean),
  volumeId: Schema.optionalKey(
    Ids.VolumeId.annotate({
      description:
        "Target volume ID in the same project. Defaults to the original backed-up volume. Unprepared volumes are prepared before restoring.",
    }),
  ),
}).annotate({
  identifier: "RestoreRequest",
  description:
    "Restores a backup into a volume. Stops all servers mounting the target volume, creates a safety backup, restores the archive, and restarts those servers unless `keepStopped` is true.",
});
export type RestoreRequest = typeof RestoreRequest.Type;

export const BackupArchive = Schema.Uint8Array.pipe(
  HttpApiSchema.asUint8Array({ contentType: "application/zstd" }),
).annotate({
  identifier: "BackupArchive",
  description:
    "Stored backup archive streamed as zstd-compressed tar (`.tar.zst`) or uncompressed tar (`application/x-tar` for legacy backups), preserving numeric owners and file modes. `Content-Disposition` carries the filename and `X-Download-Length` carries the expected byte length. Requires the same permissions as restoring the backup.",
});

export const DOWNLOAD_LENGTH_HEADER = "x-download-length";
export const UPLOAD_LENGTH_HEADER = "x-upload-length";

export const VolumeUpload = Schema.Uint8Array.pipe(
  HttpApiSchema.asUint8Array({ contentType: "application/octet-stream" }),
).annotate({
  identifier: "VolumeUpload",
  description: `Stream a tar (plain, gzip, bzip2, xz or zstd) or zip archive. Declare the exact byte count with Content-Length or X-Upload-Length. If both are present they must match. The limit is the space available on an empty volume plus one sixteenth of that space for archive overhead (at least 1 MiB), capped at ${UPLOAD_MAX_BYTES} bytes. Larger archives return 413. The node stores the archive locally as an \`uploaded\` backup for ${UPLOAD_KEPT_HOURS} hours or until restored. Restore checks the archive in full before using it. Each volume accepts one upload at a time. A new upload expires earlier uploads for the same volume.`,
});

export const OperationAccepted = Schema.Struct({ operationId: Ids.OperationId }).annotate({
  identifier: "OperationAccepted",
  description: "Background operation started. Poll `/v1/operations/:operationId` for status.",
});
export type OperationAccepted = typeof OperationAccepted.Type;

export const BackupAccepted = Schema.Struct({
  operationId: Ids.OperationId,
  backupId: Ids.BackupId,
}).annotate({
  identifier: "BackupAccepted",
  description:
    "Backup operation started. Poll `/v1/operations/:operationId` for progress; the backup appears in listings once stored.",
});
export type BackupAccepted = typeof BackupAccepted.Type;
