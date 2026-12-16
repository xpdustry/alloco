/** Wire schemas for backup policies, volume backups, restores, and volume exports and imports. */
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
} from "./pure/Retention.ts";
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
  description:
    "How many scheduled backups each tier keeps: the newest `last`, then the newest of each hour, day, week and month.",
});
export type BackupTiers = typeof BackupTiers.Type;

export const BackupDestination = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("local") }),
  Schema.Struct({
    kind: Schema.Literal("s3"),
    integrationId: Ids.IntegrationId,
    bucket: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)),
    region: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
    prefix: Schema.String.check(Schema.isMaxLength(512)),
    addressing: Schema.Literals(["path", "virtual"]),
  }),
])
  .annotate({
    identifier: "BackupDestination",
    description:
      "`local` is the node's own backup directory; `s3` a bucket reached with an S3 integration of the same organisation.",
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
  tiers: BackupTiers,
  destination: BackupDestination,
}).annotate({ identifier: "BackupPolicyCreate" });
export type BackupPolicyCreate = typeof BackupPolicyCreate.Type;

export const BackupPolicyUpdate = Schema.Struct({
  name: Schema.optionalKey(Name),
  tiers: Schema.optionalKey(BackupTiers),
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
  description: `\`scheduled\` backups are kept as their policy's tiers say. \`safety\` is the backup a restore takes first: the newest ${SAFETY_BACKUPS_KEPT} of each volume are kept. \`manual\` ones stay until someone deletes them; a volume holds at most ${MANUAL_BACKUPS_MAX}. A failed backup is kept ${FAILED_BACKUP_DAYS} days after it fails. \`export\` and \`uploaded\` are transfers, not restore points: an export is a copy of a volume for download, managed files left out, kept ${EXPORT_KEPT_HOURS} hours on the node (a volume keeps its latest); an upload is an archive someone sent to restore, kept ${UPLOAD_KEPT_HOURS} hours or until it is restored. Both expire at \`expiresAt\`.`,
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
      "What the stored archive is. alloco's own backups and exports are `tar.zst` (older backups `tar`); an upload is whatever was sent, read from its first bytes. `null` while an upload arrives.",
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
    "Only a `done` backup restores. `deleting`: its deletion started and finishes on a later pass. `missing`: its archive is no longer in its destination; it is listed until deleted.",
});

export const BackupVolume = Schema.Struct({ id: Ids.VolumeId, name: Schema.String }).annotate({
  identifier: "BackupVolume",
  description: "A volume as it was named when backed up: it may be gone since.",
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
      "Includes managed files, which may contain secret values. Restoring requires Config write permission on the project. Downloading requires permission to reveal project secrets.",
  }),
  format: Schema.NullOr(ArchiveFormat),
  createdAt: Schema.DateTimeUtcFromString,
  finishedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  expiresAt: Schema.NullOr(
    Schema.DateTimeUtcFromString.annotate({
      description: "When an `export` or `uploaded` transfer is deleted; `null` for backups.",
    }),
  ),
}).annotate({
  identifier: "Backup",
  description: "Belongs to its project, and outlives the servers and volumes it came from.",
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
      description:
        "The volume to restore into, of the backup's project: the backed-up volume when left out, which may be gone since. A volume no server mounted yet is prepared first.",
    }),
  ),
}).annotate({
  identifier: "RestoreRequest",
  description:
    "A restore stops every server mounting the volume and takes a safety backup first; they start again afterwards unless `keepStopped`.",
});
export type RestoreRequest = typeof RestoreRequest.Type;

export const BackupArchive = Schema.Uint8Array.pipe(
  HttpApiSchema.asUint8Array({ contentType: "application/zstd" }),
).annotate({
  identifier: "BackupArchive",
  description:
    "A finished backup's archive as stored: a zstd-compressed tar of the volume (`.tar.zst`), numeric owners and modes kept; backups from before compression are a plain tar (`application/x-tar`). `Content-Disposition` names which. Reading it needs the rights restoring it into its project does.",
});

export const VolumeUpload = Schema.Uint8Array.pipe(
  HttpApiSchema.asUint8Array({ contentType: "application/octet-stream" }),
).annotate({
  identifier: "VolumeUpload",
  description: `An archive to restore into the volume, streamed as the body with its \`Content-Length\`: a tar (plain, gzip, bzip2, xz or zstd) or a zip. At most the volume's whole cap plus an allowance for the archive's own overhead (a sixteenth of that room, at least 1 MiB), and never more than ${UPLOAD_MAX_BYTES} bytes: larger bodies are refused with 413, early when \`Content-Length\` says so. It is stored on this node as an \`uploaded\` backup, kept ${UPLOAD_KEPT_HOURS} hours or until restored; nothing reads it until it is restored, which checks it in full first. One upload arrives into a volume at a time; a new one expires the volume's earlier uploads.`,
});

export const OperationAccepted = Schema.Struct({ operationId: Ids.OperationId }).annotate({
  identifier: "OperationAccepted",
  description: "The work runs in the background: follow it at `/v1/operations/:operationId`.",
});
export type OperationAccepted = typeof OperationAccepted.Type;

export const BackupAccepted = Schema.Struct({
  operationId: Ids.OperationId,
  backupId: Ids.BackupId,
}).annotate({
  identifier: "BackupAccepted",
  description:
    "The copy runs in the background: follow it at `/v1/operations/:operationId`; the backup is listed once it is stored.",
});
export type BackupAccepted = typeof BackupAccepted.Type;
