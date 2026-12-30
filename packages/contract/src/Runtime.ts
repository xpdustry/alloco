import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import { Actor, Budget, Scope } from "./Access.ts";
import { ConsoleLine } from "./Console.ts";
import { Conflict, NotFound, ValidationProblem } from "./Errors.ts";
import { Cursor, EventScope, OperationState, StepState, UnitState } from "./Events.ts";
import * as Ids from "./Ids.ts";
import * as Ownership from "./Ownership.ts";
import { Name, Revision, listingChoices } from "./Scalars.ts";

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Amount = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
const PositiveBytes = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
);
const ContainerIdNumber = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: 2_147_483_647 }),
).annotate({ description: "Container UID or GID." });
export const ContainerUid = Schema.Int.pipe(Schema.refine(Ownership.isContainerUid)).annotate({
  identifier: "ContainerUid",
});
export const ContainerGid = Schema.Int.pipe(Schema.refine(Ownership.isContainerGid)).annotate({
  identifier: "ContainerGid",
});
const Target = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)).annotate({
  description: "Absolute normalized path inside the container.",
});

export const VolumeMounter = Schema.Struct({
  unitId: Ids.UnitId,
  unitName: Schema.String,
  target: Schema.String,
  readOnly: Schema.Boolean,
}).annotate({ identifier: "VolumeMounter" });
export type VolumeMounter = typeof VolumeMounter.Type;

const VolumeAllocation = Schema.Struct({
  id: Ids.AllocationId,
  quota: Schema.NullOr(Schema.Literals(["hard", "soft"])),
  createdAt: Schema.DateTimeUtcFromString,
}).annotate({
  identifier: "VolumeAllocation",
  description:
    "`quota` is `null` until prepared: `hard` (kernel quota) or `soft` (directory scan).",
});

const INCLUDE_MANAGED_FILES =
  "Include managed files in backups (may contain secrets readable by anyone downloading a backup). Changing this does not alter existing backups.";

export const BackupsSkipped = Schema.Literals(["not_needed", "elsewhere"]).annotate({
  identifier: "BackupsSkipped",
  description:
    "Why backups are skipped (`not_needed` or `elsewhere`). Silences Node Health warnings.",
});
export type BackupsSkipped = typeof BackupsSkipped.Type;

export const AcceptVolumeFiles = Schema.Struct({ revision: Revision }).annotate({
  identifier: "AcceptVolumeFiles",
});
export const Volume = Schema.Struct({
  incomplete: Schema.optionalKey(
    Schema.Struct({
      operation: Schema.NullOr(Ids.OperationId),
      held: Schema.Boolean.annotate({
        description: "True while a restore still holds the volume.",
      }),
      safetyAt: Schema.optionalKey(Schema.NullOr(Schema.Int)),
      starts: Schema.optionalKey(Schema.Array(Name)),
      safety: Schema.NullOr(Ids.BackupId),
      available: Schema.Boolean,
      files: Schema.optionalKey(Count),
    }),
  ),
  id: Ids.VolumeId,
  projectId: Ids.ProjectId,
  name: Name,
  capBytes: PositiveBytes,
  ownerUid: Schema.NullOr(ContainerUid),
  ownerGid: Schema.NullOr(ContainerGid),
  shareGroupGid: Schema.NullOr(ContainerIdNumber),
  backupPolicyId: Schema.NullOr(Ids.BackupPolicyId),
  backupsSkipped: Schema.NullOr(BackupsSkipped),
  includeManagedFiles: Schema.Boolean.annotate({ description: INCLUDE_MANAGED_FILES }),
  allocation: Schema.NullOr(VolumeAllocation),
  mounters: Schema.Array(VolumeMounter),
  revision: Revision,
  createdAt: Schema.DateTimeUtcFromString,
}).annotate({
  identifier: "Volume",
  description:
    "Volume capped at `capBytes` against the org disk budget. `ownerUid`/`ownerGid` are `null` until first mount.",
});
export type Volume = typeof Volume.Type;

export const acceptFilesCommand = (volume: Volume) =>
  `alloco volume accept-files ${volume.id} --confirm-revision ${volume.revision}`;

export const interruptedFiles = ({ incomplete: write }: Volume) => {
  if (write === undefined) return "";
  const at =
    write.safetyAt == null
      ? ""
      : " from " + DateTime.formatIso(DateTime.makeUnsafe(write.safetyAt));
  const files = write.files === undefined ? "" : ` ${write.files} files now.`;
  const safety =
    write.safety === null
      ? "No safety backup."
      : `Safety backup ${write.safety}${at} is ${write.available ? "protected" : "missing"}.`;
  return `An interrupted restore may have left incomplete files.${files} Servers and backups are blocked. ${safety}`;
};

export const VolumeList = Schema.Struct({
  cursor: Cursor,
  volumes: Schema.Array(Volume),
}).annotate({ identifier: "VolumeList" });

export const ProjectVolumeList = Schema.Struct({
  cursor: Cursor,
  projects: Schema.Array(
    Schema.Struct({ projectId: Ids.ProjectId, volumes: VolumeList.fields.volumes }),
  ),
}).annotate({ identifier: "ProjectVolumeList" });

export const VolumeSnapshot = Schema.Struct({ cursor: Cursor, volume: Volume }).annotate({
  identifier: "VolumeSnapshot",
});

export const VolumeCreate = Schema.Struct({
  name: Name,
  capBytes: PositiveBytes,
  ownerUid: Schema.optionalKey(ContainerIdNumber),
  ownerGid: Schema.optionalKey(ContainerIdNumber),
  shareGroupGid: ContainerIdNumber.pipe(Schema.NullOr, Schema.optionalKey),
})
  .check(
    Schema.makeFilter((volume) =>
      (volume.ownerUid === undefined) === (volume.ownerGid === undefined)
        ? undefined
        : { path: ["ownerUid"], issue: "provide both ownerUid and ownerGid, or neither" },
    ),
  )
  .annotate({
    identifier: "VolumeCreate",
    description:
      "When `ownerUid` and `ownerGid` are omitted, the first mounting server claims ownership.",
  });
export type VolumeCreate = typeof VolumeCreate.Type;

export const VolumeCapUpdate = Schema.Struct({
  capBytes: PositiveBytes,
  revision: Revision,
}).annotate({
  identifier: "VolumeCapUpdate",
  description: "Must be at least current usage and within remaining org disk budget.",
});
export type VolumeCapUpdate = typeof VolumeCapUpdate.Type;

export const VolumeBackupPolicyUpdate = Schema.Struct({
  backupPolicyId: Schema.NullOr(Ids.BackupPolicyId),
  backupsSkipped: Schema.optionalKey(
    Schema.NullOr(BackupsSkipped).annotate({
      description:
        "Requires `backupPolicyId: null`. Omit to leave unchanged; attaching a policy clears it.",
    }),
  ),
  includeManagedFiles: Schema.optionalKey(
    Schema.Boolean.annotate({
      description: `${INCLUDE_MANAGED_FILES} \`true\` needs \`secrets.manage\`. Omit to keep.`,
    }),
  ),
  revision: Revision,
})
  .check(
    Schema.makeFilter((update) =>
      (update.backupsSkipped ?? null) !== null && update.backupPolicyId !== null
        ? {
            path: ["backupsSkipped"],
            issue: "a volume with a backup policy cannot skip backups",
          }
        : undefined,
    ),
  )
  .annotate({
    identifier: "VolumeBackupPolicyUpdate",
    description: "Attach a backup policy, or `null` to detach.",
  });
export type VolumeBackupPolicyUpdate = typeof VolumeBackupPolicyUpdate.Type;

export const VolumeUsage = Schema.Struct({
  volumeId: Ids.VolumeId,
  bytesUsed: Count,
  inodesUsed: Count,
  capBytes: PositiveBytes,
  source: Schema.Literals(["quota", "walk"]),
  unmeasured: Schema.optionalKey(
    Schema.Struct({
      reason: Schema.Literals(["depth", "entries", "time"]),
      path: Schema.String,
    }),
  ),
}).annotate({
  identifier: "VolumeUsage",
  description:
    "`quota` (kernel quota) or `walk` (directory scan). `unmeasured` means the scan hit a limit; counts are partial and the volume is treated as full.",
});
export type VolumeUsage = typeof VolumeUsage.Type;

export const VolumeUsageSnapshot = Schema.Struct({ cursor: Cursor, usage: VolumeUsage }).annotate({
  identifier: "VolumeUsageSnapshot",
});

export const VolumeUsageList = Schema.Struct({
  cursor: Cursor,
  usages: Schema.Array(VolumeUsage),
}).annotate({ identifier: "VolumeUsageList" });

export const ManagedFile = Schema.Struct({
  id: Ids.ManagedFileId,
  unitId: Ids.UnitId,
  target: Schema.String,
  executable: Schema.Boolean,
  content: Schema.String,
  bytes: Count,
  large: Schema.Boolean,
  revision: Revision,
  createdAt: Schema.DateTimeUtcFromString,
}).annotate({
  identifier: "ManagedFile",
  description:
    "Rewritten before each start, expanding `{{NAME}}` (`\\{{` escapes). `content` is the unrendered template. Modes: `0755`/`0644`, or `0500`/`0400` when rendering secrets.",
});
export type ManagedFile = typeof ManagedFile.Type;

export const ManagedFileList = Schema.Struct({
  cursor: Cursor,
  files: Schema.Array(ManagedFile),
}).annotate({ identifier: "ManagedFileList" });

export const ManagedFileCreate = Schema.Struct({
  target: Target,
  content: Schema.String,
  executable: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "ManagedFileCreate", description: "`executable` defaults to `false`." });
export type ManagedFileCreate = typeof ManagedFileCreate.Type;

export const ManagedFileUpdate = Schema.Struct({
  content: Schema.optionalKey(Schema.String),
  executable: Schema.optionalKey(Schema.Boolean),
  revision: Revision,
}).annotate({
  identifier: "ManagedFileUpdate",
});
export type ManagedFileUpdate = typeof ManagedFileUpdate.Type;

export const ManagedFilePreviewRequest = Schema.Struct({
  content: Schema.String,
}).annotate({
  identifier: "ManagedFilePreviewRequest",
});

export const ManagedFilePreview = Schema.Struct({
  content: Schema.String,
  containsSecret: Schema.Boolean.annotate({
    description: "True when the template references a secret (masked in `content`).",
  }),
}).annotate({
  identifier: "ManagedFilePreview",
  description:
    "Rendered preview without saving; secrets are masked and not read (runtime errors from secret contents appear on start).",
});

export const PatchFormat = Schema.Literals(["properties", "ini", "yaml", "json"])
  .annotate({
    identifier: "PatchFormat",
  })
  .pipe(listingChoices);
export type PatchFormat = typeof PatchFormat.Type;

export const PatchScalar = Schema.Union([Schema.String, Schema.Finite, Schema.Boolean]).annotate({
  identifier: "PatchScalar",
});
export type PatchScalar = typeof PatchScalar.Type;

const PatchKey = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512));

export const KeyPatchEntry = Schema.Struct({
  key: Schema.String,
  value: PatchScalar,
}).annotate({ identifier: "KeyPatchEntry" });
export type KeyPatchEntry = typeof KeyPatchEntry.Type;

export const KeyPatch = Schema.Struct({
  unitId: Ids.UnitId,
  target: Schema.String,
  format: PatchFormat,
  entries: Schema.Array(KeyPatchEntry),
  revision: Revision,
  createdAt: Schema.DateTimeUtcFromString,
}).annotate({
  identifier: "KeyPatch",
  description: "Config keys applied to `target` before every start.",
});
export type KeyPatch = typeof KeyPatch.Type;

export const KeyPatchList = Schema.Struct({
  cursor: Cursor,
  patches: Schema.Array(KeyPatch),
}).annotate({ identifier: "KeyPatchList" });

export const KeyPatchSet = Schema.Struct({
  target: Target,
  format: PatchFormat,
  entries: Schema.Array(Schema.Struct({ key: PatchKey, value: PatchScalar })).check(
    Schema.isMaxLength(256),
  ),
  revision: Schema.NullOr(Revision),
}).annotate({
  identifier: "KeyPatchSet",
  description:
    "`revision: null` creates; matching `revision` updates. Secret variables are not allowed.",
});
export type KeyPatchSet = typeof KeyPatchSet.Type;

export const PowerAction = Schema.Literals(["start", "stop", "restart", "cancel_wait"])
  .annotate({
    identifier: "PowerAction",
  })
  .pipe(listingChoices);
export type PowerAction = typeof PowerAction.Type;

export const PowerActionResult = Schema.Struct({
  unitId: Ids.UnitId,
  action: PowerAction,
  state: Schema.NullOr(UnitState),
  runId: Schema.optionalKey(Schema.NullOr(Ids.RunId)),
}).annotate({
  identifier: "PowerActionResult",
  description: "Starts proceed asynchronously. `runId` is `null` if the run has not opened yet.",
});

export const OperationStep = Schema.Struct({
  index: Count,
  tag: Schema.String,
  state: StepState,
  attempts: Count,
  hasLogs: Schema.optionalKey(
    Schema.Boolean.annotate({
      description: "Whether readable logs exist for this attempt.",
    }),
  ),
  startedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  finishedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
}).annotate({ identifier: "OperationStep" });
export type OperationStep = typeof OperationStep.Type;

export const OperationOutputCursor = Schema.String.check(
  Schema.isPattern(/^(?:0|[1-9]\d*):[1-9]\d*$/u),
).annotate({
  identifier: "OperationOutputCursor",
  description: "`<step>:<attempt>` position in worker output.",
});
export type OperationOutputCursor = typeof OperationOutputCursor.Type;

export const OperationProblem = Schema.Union([Conflict, ValidationProblem, NotFound]).annotate({
  identifier: "OperationProblem",
});
export type OperationProblem = typeof OperationProblem.Type;

const OperationProgress = Schema.Struct({ done: Count, total: Count }).annotate({
  identifier: "OperationProgress",
  description: "Processed and total bytes.",
});

export const OperationPhase = Schema.Literals([
  "running",
  "attention",
  "abandoning",
  "ending",
  "blocked",
  "done",
  "failed",
  "cancelled",
]).annotate({ identifier: "OperationPhase" });
const RecoveryDecision = Schema.Literals(["retry", "abandon"]);
export const OperationMachine = Schema.Struct({
  phase: OperationPhase,
  next: Schema.Literals(["run_steps", "stop_workers", "cleanup", "recover", "none"]),
  recovery: Schema.Array(RecoveryDecision),
  history: Schema.Array(
    Schema.Struct({
      phase: OperationPhase,
      event: Schema.String,
      at: Schema.DateTimeUtcFromString,
    }),
  ),
  truncated: Schema.Boolean,
}).annotate({
  identifier: "OperationMachine",
  description: "Detail reads only. Up to 32 recent phase transitions.",
});
export type OperationMachine = typeof OperationMachine.Type;

export const Operation = Schema.Struct({
  machine: Schema.optionalKey(OperationMachine),
  id: Ids.OperationId,
  kind: Schema.String,
  actor: Actor,
  state: OperationState,
  scope: EventScope,
  volumeId: Schema.optionalKey(Ids.VolumeId),
  error: Schema.NullOr(Schema.String),
  problem: Schema.NullOr(OperationProblem),
  steps: Schema.Array(OperationStep),
  outputCursor: Schema.NullOr(OperationOutputCursor),
  progress: Schema.optional(OperationProgress),
  createdAt: Schema.DateTimeUtcFromString,
  finishedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
}).annotate({
  identifier: "Operation",
  description:
    "`needs_attention` waits for recovery. `outputCursor` is the latest `<step>:<attempt>` with readable logs, or `null`. `progress` appears on detail reads during compression.",
});
export type Operation = typeof Operation.Type;

export const OperationSnapshot = Schema.Struct({ cursor: Cursor, operation: Operation }).annotate({
  identifier: "OperationSnapshot",
});

export const Place = Schema.Union([Scope, Schema.Literal("node")]).annotate({
  identifier: "Place",
  description: "`node`, `org:<id>`, `project:<id>`, or `unit:<id>`. Includes child scopes.",
});
export type Place = typeof Place.Type;

export const MAX_PAGE_LIMIT = 200;

export const OperationList = Schema.Struct({
  cursor: Cursor,
  operations: Schema.Array(Operation),
  nextBefore: Schema.NullOr(Ids.OperationId),
}).annotate({
  identifier: "OperationList",
  description: "Newest first. Pass `nextBefore` as `before` for older ones.",
});
export type OperationList = typeof OperationList.Type;

export const OperationOutput = Schema.Struct({
  step: Count,
  tag: Schema.String,
  attempts: Count,
  outcome: Schema.Literals(["exited", "timed_out"]),
  exitCode: Schema.NullOr(Schema.Int),
  output: Schema.String,
}).annotate({
  identifier: "OperationOutput",
  description: "Redacted worker output. `exitCode` is `null` on timeout.",
});
export type OperationOutput = typeof OperationOutput.Type;

export const OperationLog = Schema.Struct({
  cursor: Cursor,
  entries: Schema.Array(OperationOutput),
  outputCursor: Schema.NullOr(OperationOutputCursor),
}).annotate({
  identifier: "OperationLog",
  description:
    "Entries after `after` (`<step>:<attempt>`). Pass `outputCursor` as `after` to poll.",
});
export type OperationLog = typeof OperationLog.Type;

export const OperationRecover = Schema.Struct({
  decision: RecoveryDecision,
}).annotate({
  identifier: "OperationRecover",
  description: "`retry` reruns the failed step; `abandon` cancels remaining steps.",
});
export type OperationRecover = typeof OperationRecover.Type;

export const RunCause = Schema.Literals([
  "crash",
  "oom",
  "planned_stop",
  "manual_stop",
  "engine_restart",
  "unknown",
]).annotate({
  identifier: "RunCause",
  description:
    "`crash`/`oom` trigger auto-restart. `planned_stop` was by alloco. `engine_restart` means node restart. `unknown` means exit cause was lost. `manual_stop` is legacy.",
});
export type RunCause = typeof RunCause.Type;

export const UnitRun = Schema.Struct({
  id: Ids.RunId,
  startedAt: Schema.DateTimeUtcFromString,
  exitedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  exitCode: Schema.NullOr(Schema.Int),
  cause: Schema.NullOr(RunCause),
  hasLogs: Schema.Boolean,
  firstSeq: Schema.optionalKey(Schema.NullOr(Schema.Int)),
}).annotate({
  identifier: "UnitRun",
  description: "`exitedAt` and `cause` are `null` while running.",
});
export type UnitRun = typeof UnitRun.Type;

export const RunLogs = Schema.Struct({
  lines: Schema.Array(ConsoleLine),
  truncated: Schema.Boolean,
  available: Schema.Boolean,
}).annotate({
  identifier: "RunLogs",
  description: "Oldest first. `available` is `false` when logs aged out or had no start marker.",
});
export type RunLogs = typeof RunLogs.Type;

export const UnitRunList = Schema.Struct({
  cursor: Cursor,
  runs: Schema.Array(UnitRun),
  nextBefore: Schema.NullOr(Ids.RunId),
}).annotate({
  identifier: "UnitRunList",
  description: "Newest first. Pass `nextBefore` as `before` for older runs.",
});
export type UnitRunList = typeof UnitRunList.Type;

export const HoldUser = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("runtime") }),
  Schema.Struct({
    kind: Schema.Literal("worker"),
    operationId: Ids.OperationId,
    step: Count,
  }),
]).annotate({
  identifier: "HoldUser",
});
export type HoldUser = typeof HoldUser.Type;

export const BudgetHold = Schema.Struct({
  unitId: Schema.NullOr(Ids.UnitId),
  cpuMillis: Count,
  memoryMiB: Count,
  ownerOperationId: Schema.NullOr(Ids.OperationId),
  users: Schema.Array(HoldUser),
  updatedAt: Schema.DateTimeUtcFromString,
}).annotate({
  identifier: "BudgetHold",
  description:
    "Active CPU (millicores) and memory (MiB) reservation. `unitId` is `null` for non-unit holds.",
});
export type BudgetHold = typeof BudgetHold.Type;

export const OrganisationUsage = Schema.Struct({
  organisationId: Ids.OrgId,
  budget: Budget,
  held: Schema.Struct({ cpuMillis: Count, memoryMiB: Count, diskMiB: Count }).annotate({
    identifier: "Held",
    description: "Reserved CPU (millicores), memory (MiB) and volume caps (MiB), rounded up.",
  }),
  free: Schema.Struct({
    cpuMillis: Schema.NullOr(Schema.Int),
    memoryBytes: Schema.NullOr(Schema.Int),
    diskBytes: Schema.NullOr(Schema.Int),
  }).annotate({
    identifier: "Free",
    description:
      "Remaining headroom (millicores, bytes); negative if over budget, `null` if unlimited.",
  }),
  holds: Schema.Array(BudgetHold),
}).annotate({
  identifier: "OrganisationUsage",
});
export type OrganisationUsage = typeof OrganisationUsage.Type;

export const OrganisationUsageSnapshot = Schema.Struct({
  cursor: Cursor,
  usage: OrganisationUsage,
}).annotate({ identifier: "OrganisationUsageSnapshot" });

export const OrganisationUsageList = Schema.Struct({
  cursor: Cursor,
  usages: Schema.Array(OrganisationUsage),
}).annotate({ identifier: "OrganisationUsageList" });

export const MetricSample = Schema.Struct({
  runId: Ids.RunId,
  sampledAt: Schema.DateTimeUtcFromString,
  intervalMs: Count,
  cpuCores: Amount,
  memoryBytes: Count,
  rxBytesTotal: Count,
  txBytesTotal: Count,
  readBytesTotal: Count,
  writtenBytesTotal: Count,
}).annotate({
  identifier: "MetricSample",
  description: "High-resolution sample retained for 1 hour.",
});
export type MetricSample = typeof MetricSample.Type;

export const MetricRollup = Schema.Struct({
  bucket: Schema.DateTimeUtcFromString,
  cpuNanos: Count,
  memoryBytesMax: Count,
  rxBytes: Count,
  txBytes: Count,
  readBytes: Count,
  writtenBytes: Count,
}).annotate({
  identifier: "MetricRollup",
  description: "Per-minute rollup retained for 7 days.",
});
export type MetricRollup = typeof MetricRollup.Type;

export const UnitMetrics = Schema.Struct({
  unitId: Ids.UnitId,
  samples: Schema.Array(MetricSample),
  rollups: Schema.Array(MetricRollup),
}).annotate({
  identifier: "UnitMetrics",
  description: "Oldest first.",
});
export type UnitMetrics = typeof UnitMetrics.Type;

export const UnitMetricsSnapshot = Schema.Struct({
  cursor: Cursor,
  metrics: UnitMetrics,
}).annotate({ identifier: "UnitMetricsSnapshot" });
