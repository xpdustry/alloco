/** Wire schemas for backup policies, volume backups, and restores. */
import { HttpApiSchema } from "effect/http-api";
import * as Schema from "effect/Schema";

import { Cursor } from "./Events.ts";
import * as Ids from "./Ids.ts";
import { FAILED_BACKUP_DAYS, MANUAL_BACKUPS_MAX, SAFETY_BACKUPS_KEPT } from "./pure/Retention.ts";
import { Name, Revision } from "./Scalars.ts";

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
]).annotate({
  identifier: "BackupDestination",
  description:
    "`local` is the node's own backup directory; `s3` a bucket reached with an S3 integration of the same organisation.",
});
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

export const BackupKind = Schema.Literals(["scheduled", "manual", "safety"]).annotate({
  identifier: "BackupKind",
  description: `\`scheduled\` backups are kept as their policy's tiers say. \`safety\` is the backup a restore takes first: the newest ${SAFETY_BACKUPS_KEPT} of each volume are kept. \`manual\` ones stay until someone deletes them; a volume holds at most ${MANUAL_BACKUPS_MAX}. A failed backup is kept ${FAILED_BACKUP_DAYS} days after it fails.`,
});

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
  createdAt: Schema.DateTimeUtcFromString,
  finishedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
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

export const OperationAccepted = Schema.Struct({ operationId: Ids.OperationId }).annotate({
  identifier: "OperationAccepted",
  description: "The work runs in the background: follow it at `/v1/operations/:operationId`.",
});
export type OperationAccepted = typeof OperationAccepted.Type;
