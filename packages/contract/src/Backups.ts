import { HttpApiSchema } from "effect/http-api";
import * as Schema from "effect/Schema";

import { Cursor } from "./Events.ts";
import * as Ids from "./Ids.ts";
import {
  EXPORT_KEPT_HOURS,
  FAILED_BACKUP_DAYS,
  MANUAL_BACKUPS_MAX,
  SAFETY_BACKUPS_KEPT,
  UPLOAD_KEPT_HOURS,
  UPLOAD_MAX_BYTES,
} from "./Retention.ts";
import { Name, Revision, listingChoices } from "./Scalars.ts";

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const BackupTiers = Schema.Struct({
  last: Schema.optionalKey(Count),
  hourly: Schema.optionalKey(Count),
  daily: Schema.optionalKey(Count),
  weekly: Schema.optionalKey(Count),
  monthly: Schema.optionalKey(Count),
}).annotate({
  identifier: "BackupTiers",
  description: "Retention counts per tier. Newest backup with confirmed saves is always kept.",
});
export type BackupTiers = typeof BackupTiers.Type;

export const SCHEDULING_TIERS = ["hourly", "daily", "weekly", "monthly"] as const;

/** Whether these tiers ever start a backup. `last` only keeps backups that another tier started. */
export const schedules = (tiers: BackupTiers) =>
  SCHEDULING_TIERS.some((tier) => (tiers[tier] ?? 0) > 0);

const TIERS_TO_SAVE = BackupTiers.annotate({
  description:
    "At least one of `hourly`, `daily`, `weekly` or `monthly` must be > 0 (`last` does not schedule).",
});

/** What a backup or an export does to the servers that write to its volume. */
export const PAUSES =
  "Writing servers pause up to 20s while copying (volumes over 256 MiB without snapshots require them stopped).";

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
    description: "`local` node directory or org `s3` integration.",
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

export const BackupPolicyList = Schema.Struct({
  cursor: Cursor,
  policies: Schema.Array(BackupPolicy),
}).annotate({ identifier: "BackupPolicyList" });

export const BackupKind = Schema.Literals([
  "scheduled",
  "manual",
  "safety",
  "export",
  "uploaded",
]).annotate({
  identifier: "BackupKind",
  description: `\`scheduled\`: follows policy. \`safety\`: pre-restore (up to ${SAFETY_BACKUPS_KEPT}/volume). \`manual\`: kept until deleted (up to ${MANUAL_BACKUPS_MAX}/volume). Failed: kept ${FAILED_BACKUP_DAYS}d. \`export\` (no managed files, ${EXPORT_KEPT_HOURS}h, latest only) and \`uploaded\` (${UPLOAD_KEPT_HOURS}h or until restored) expire at \`expiresAt\`.`,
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
  description: "Only `done` can be restored. `missing` means the archive file is absent.",
});

const BackupVolume = Schema.Struct({ id: Ids.VolumeId, name: Schema.String }).annotate({
  identifier: "BackupVolume",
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
      "May contain secrets. Restoring and downloading require `secrets.manage` on the project.",
  }),
  saveUnconfirmed: Schema.Boolean.annotate({
    description: "True if a running server did not confirm saving before copy.",
  }),
  format: Schema.NullOr(ArchiveFormat),
  createdAt: Schema.DateTimeUtcFromString,
  finishedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  expiresAt: Schema.NullOr(
    Schema.DateTimeUtcFromString.annotate({
      description: "Expiry for `export` and `uploaded`; `null` otherwise.",
    }),
  ),
}).annotate({
  identifier: "Backup",
});
export type Backup = typeof Backup.Type;

export const BackupList = Schema.Struct({
  cursor: Cursor,
  backups: Schema.Array(Backup),
}).annotate({ identifier: "BackupList" });

export const BackupSnapshot = Schema.Struct({ cursor: Cursor, backup: Backup }).annotate({
  identifier: "BackupSnapshot",
});

export const RestoreRequest = Schema.Struct({
  keepStopped: Schema.optionalKey(Schema.Boolean),
  volumeId: Schema.optionalKey(
    Ids.VolumeId.annotate({
      description: "Target volume in the same project (defaults to original).",
    }),
  ),
}).annotate({
  identifier: "RestoreRequest",
  description:
    "Stops mounting servers, takes a safety backup, restores, and restarts unless `keepStopped` is true.",
});

export const BackupArchive = Schema.Uint8Array.pipe(
  HttpApiSchema.asUint8Array({ contentType: "application/zstd" }),
).annotate({
  identifier: "BackupArchive",
  description:
    "Archive stream (`.tar.zst` or legacy `.tar`) with `Content-Disposition` and `X-Download-Length`.",
});

export const DOWNLOAD_LENGTH_HEADER = "x-download-length";
export const UPLOAD_LENGTH_HEADER = "x-upload-length";

export const VolumeUpload = Schema.Uint8Array.pipe(
  HttpApiSchema.asUint8Array({ contentType: "application/octet-stream" }),
).annotate({
  identifier: "VolumeUpload",
  description: `Tar (plain/gz/bz2/xz/zst) or zip archive. Set exact byte length via Content-Length or X-Upload-Length (capped at ${UPLOAD_MAX_BYTES} bytes, 413 if larger). Stored ${UPLOAD_KEPT_HOURS}h or until restored; new upload expires earlier ones.`,
});

export const OperationAccepted = Schema.Struct({ operationId: Ids.OperationId }).annotate({
  identifier: "OperationAccepted",
  description: "Poll `/api/operations/:operationId` for status.",
});
export type OperationAccepted = typeof OperationAccepted.Type;

export const BackupAccepted = Schema.Struct({
  operationId: Ids.OperationId,
  backupId: Ids.BackupId,
}).annotate({
  identifier: "BackupAccepted",
});
export type BackupAccepted = typeof BackupAccepted.Type;
