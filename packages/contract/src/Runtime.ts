/**
 * Wire schemas for `storage/`, `lifecycle/`, and `ops/`: volumes, managed files and keys,
 * power actions, operations, and unit metrics.
 */
import * as Schema from "effect/Schema";

import { Actor, Budget, Scope } from "./Access.ts";
import { ConsoleLine } from "./Console.ts";
import { Conflict, NotFound, ValidationProblem } from "./Errors.ts";
import { Cursor, EventScope, OperationState, StepState, UnitState } from "./Events.ts";
import * as Ids from "./Ids.ts";
import * as Ownership from "./pure/Ownership.ts";
import { Name, Revision, listingChoices } from "./Scalars.ts";

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Amount = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
const PositiveBytes = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
);
const ContainerIdNumber = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: 2_147_483_647 }),
).annotate({ description: "A uid or gid as the container sees it." });
/** UID inside a container's user namespace, as named by a recipe or unit spec. */
export const ContainerUid = Schema.Int.pipe(Schema.refine(Ownership.isContainerUid)).annotate({
  identifier: "ContainerUid",
});
export const ContainerGid = Schema.Int.pipe(Schema.refine(Ownership.isContainerGid)).annotate({
  identifier: "ContainerGid",
});
const Target = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)).annotate({
  description: "An absolute, normalized path inside the container.",
});

export const VolumeMounter = Schema.Struct({
  unitId: Ids.UnitId,
  unitName: Schema.String,
  target: Schema.String,
  readOnly: Schema.Boolean,
}).annotate({ identifier: "VolumeMounter", description: "A unit that mounts the volume." });
export type VolumeMounter = typeof VolumeMounter.Type;

export const VolumeAllocation = Schema.Struct({
  id: Ids.AllocationId,
  quota: Schema.NullOr(Schema.Literals(["hard", "soft"])),
  createdAt: Schema.DateTimeUtcFromString,
}).annotate({
  identifier: "VolumeAllocation",
  description:
    "The directory currently backing the volume. `quota` is `null` until preparation decided it: `hard` is the kernel's project quota, `soft` is walked usage checked at every start.",
});
export type VolumeAllocation = typeof VolumeAllocation.Type;

const INCLUDE_MANAGED_FILES =
  "Include managed files in this volume's backups. They may contain secret values that anyone who downloads a backup can read. Disabling this does not change existing backups.";

export const Volume = Schema.Struct({
  id: Ids.VolumeId,
  projectId: Ids.ProjectId,
  name: Name,
  capBytes: PositiveBytes,
  ownerUid: Schema.NullOr(ContainerUid),
  ownerGid: Schema.NullOr(ContainerGid),
  shareGroupGid: Schema.NullOr(ContainerIdNumber),
  backupPolicyId: Schema.NullOr(Ids.BackupPolicyId),
  includeManagedFiles: Schema.Boolean.annotate({ description: INCLUDE_MANAGED_FILES }),
  allocation: Schema.NullOr(VolumeAllocation),
  mounters: Schema.Array(VolumeMounter),
  revision: Revision,
  createdAt: Schema.DateTimeUtcFromString,
}).annotate({
  identifier: "Volume",
  description:
    "Persistent data of a project, capped in bytes and counted against its disk budget. `ownerUid` and `ownerGid` are `null` until the first server mounting the volume makes it its own.",
});
export type Volume = typeof Volume.Type;

export const VolumeList = Schema.Struct({
  cursor: Cursor,
  volumes: Schema.Array(Volume),
}).annotate({ identifier: "VolumeList" });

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
        : { path: ["ownerUid"], issue: "name both ownerUid and ownerGid, or neither" },
    ),
  )
  .annotate({
    identifier: "VolumeCreate",
    description:
      "Without `ownerUid` and `ownerGid`, the volume belongs to the first server that mounts it, as that server runs.",
  });
export type VolumeCreate = typeof VolumeCreate.Type;

export const VolumeCapUpdate = Schema.Struct({
  capBytes: PositiveBytes,
  revision: Revision,
}).annotate({
  identifier: "VolumeCapUpdate",
  description: "Refused below what the volume already holds, or beyond the disk budget.",
});
export type VolumeCapUpdate = typeof VolumeCapUpdate.Type;

export const VolumeBackupPolicyUpdate = Schema.Struct({
  backupPolicyId: Schema.NullOr(Ids.BackupPolicyId),
  includeManagedFiles: Schema.optionalKey(
    Schema.Boolean.annotate({
      description: `${INCLUDE_MANAGED_FILES} \`true\` requires \`secrets.manage\` on the project. Omit to leave the setting unchanged.`,
    }),
  ),
  revision: Revision,
}).annotate({
  identifier: "VolumeBackupPolicyUpdate",
  description:
    "Attaches one of the organisation's backup policies, whose schedule then backs the volume up; `null` detaches it.",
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
    "`quota` reports kernel project quota usage. `walk` reports a recent directory scan. `unmeasured` means the scan exceeded its depth, entry count or time limit. Its `path` is relative to the volume root, and counts are partial. The volume is treated as full until it can be measured.",
});
export type VolumeUsage = typeof VolumeUsage.Type;

export const VolumeUsageSnapshot = Schema.Struct({ cursor: Cursor, usage: VolumeUsage }).annotate({
  identifier: "VolumeUsageSnapshot",
});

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
    "Alloco rewrites the entire file before each start, replacing {{NAME}} with variables and built-ins. Write \\{{ for literal {{. Targets inside a volume persist there. Other targets are mounted read-only and require memory-backed storage when they contain secrets. `content` is the template, never a rendering: secrets stay out of it. An executable file is `0755`, `0500` when it renders a secret; any other is `0644`, `0400` with a secret.",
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
}).annotate({ identifier: "ManagedFileCreate", description: "Not executable by default." });
export type ManagedFileCreate = typeof ManagedFileCreate.Type;

export const ManagedFileUpdate = Schema.Struct({
  content: Schema.optionalKey(Schema.String),
  executable: Schema.optionalKey(Schema.Boolean),
  revision: Revision,
}).annotate({
  identifier: "ManagedFileUpdate",
  description:
    "`revision` is the one the change was based on: refused (`managed_file_conflict`) once the file is at another.",
});
export type ManagedFileUpdate = typeof ManagedFileUpdate.Type;

export const ManagedFilePreviewRequest = Schema.Struct({
  content: Schema.String,
}).annotate({
  identifier: "ManagedFilePreviewRequest",
  description: "A draft template, saved or not.",
});
export type ManagedFilePreviewRequest = typeof ManagedFilePreviewRequest.Type;

export const ManagedFilePreview = Schema.Struct({
  content: Schema.String,
  containsSecret: Schema.Boolean.annotate({
    description: "Whether the draft uses a secret variable, whose value is masked in `content`.",
  }),
}).annotate({
  identifier: "ManagedFilePreview",
  description:
    "The draft as the server's next start would fill it in, with a fixed mask in place of every secret. Nothing is saved. A project's variable is refused as unknown to a caller without `settings.read` on the project. Secret values are never read, so the preview cannot report a secret the start would refuse, such as one spanning lines.",
});
export type ManagedFilePreview = typeof ManagedFilePreview.Type;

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
  description:
    "Keys alloco keeps set in one file, written format-preserving before every start whatever the file held.",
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
    "Creates (`revision: null`) or replaces (the revision it was based on) the patch of one file; refused (`key_patch_conflict`) when one appeared, changed or went meanwhile. Secrets are refused.",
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
  description:
    "The action was taken. A start is admitted and goes on in the background: follow `unit.state` events. `runId`, on a start or restart, names the run it leads to: the run a restart opened, or the one a start found running; `null` when that run opens later. A later run of the unit replaced it.",
});
export type PowerActionResult = typeof PowerActionResult.Type;

export const RedeployRequest = Schema.Struct({
  force: Schema.optionalKey(
    Schema.Boolean.annotate({
      description: "Restart on the image even when its registry still names the digest it runs.",
    }),
  ),
}).annotate({ identifier: "RedeployRequest" });
export type RedeployRequest = typeof RedeployRequest.Type;

export const RedeployResult = Schema.Struct({
  unitId: Ids.UnitId,
  image: Schema.String,
  imageDigest: Schema.String.annotate({
    description: "The digest the registry names for `image` now.",
  }),
  changed: Schema.Boolean,
  operationId: Schema.NullOr(Ids.OperationId).annotate({
    description:
      "The operation that saves the new digest and restarts the server on it; `null` when nothing changed and `force` was not asked.",
  }),
}).annotate({
  identifier: "RedeployResult",
  description:
    "The server's image tag was asked at its registry with the organisation's credentials. When the digest moved (or with `force`), an operation saves it and restarts a running server on it; a stopped server runs it at its next start.",
});
export type RedeployResult = typeof RedeployResult.Type;

export const OperationStep = Schema.Struct({
  index: Count,
  tag: Schema.String,
  state: StepState,
  attempts: Count,
  hasLogs: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "Whether the caller can read a non-empty log for this attempt from the operation's /log endpoint.",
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
  description: "Opaque `<step>:<attempt>` position in an operation's worker output.",
});
export type OperationOutputCursor = typeof OperationOutputCursor.Type;

export const OperationProblem = Schema.Union([Conflict, ValidationProblem, NotFound]).annotate({
  identifier: "OperationProblem",
  description:
    "Why a failed operation was refused, as the problem the same request answered at once would have been.",
});
export type OperationProblem = typeof OperationProblem.Type;

export const OperationProgress = Schema.Struct({ done: Count, total: Count }).annotate({
  identifier: "OperationProgress",
  description: "Bytes read so far, of those there are to read.",
});

export const Operation = Schema.Struct({
  id: Ids.OperationId,
  kind: Schema.String,
  actor: Actor,
  state: OperationState,
  scope: EventScope,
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
    "Durable multi-step work; `needs_attention` waits for a person to recover it. A `failed` one that was refused may carry the `problem` saying why. `outputCursor` is the last `<step>:<attempt>` with output to read from `/log`, `null` while none has any or for a viewer who may not read it. `progress` is only on a single operation read while it runs, and only for a compression.",
});
export type Operation = typeof Operation.Type;

export const OperationSnapshot = Schema.Struct({ cursor: Cursor, operation: Operation }).annotate({
  identifier: "OperationSnapshot",
});

/** Scope of an operations or history listing: a resource scope or the node itself. */
export const Place = Schema.Union([Scope, Schema.Literal("node")]).annotate({
  identifier: "Place",
  description:
    "`org:<id>` takes in its projects and units, `project:<id>` its units; `node` is what belongs to no organisation.",
});
export type Place = typeof Place.Type;

/** Maximum entries returned per page of operations or history. */
export const MAX_PAGE_LIMIT = 200;

export const OperationList = Schema.Struct({
  cursor: Cursor,
  operations: Schema.Array(Operation),
  nextBefore: Schema.NullOr(Ids.OperationId),
}).annotate({
  identifier: "OperationList",
  description:
    "Newest first, only what the caller may read. `nextBefore`, passed as `before`, reads on; `null` when nothing older is left.",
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
  description:
    "What a step's worker printed on its latest attempt, secrets scrubbed. `exitCode` is `null` when it ran out of time.",
});
export type OperationOutput = typeof OperationOutput.Type;

export const OperationLog = Schema.Struct({
  cursor: Cursor,
  entries: Schema.Array(OperationOutput),
  outputCursor: Schema.NullOr(OperationOutputCursor),
}).annotate({
  identifier: "OperationLog",
  description:
    "Step output after `after` (`<step>:<attempt>`), in step order. Pass `outputCursor` as `after` to read only what came since, including retries.",
});
export type OperationLog = typeof OperationLog.Type;

export const OperationRecover = Schema.Struct({
  decision: Schema.Literals(["retry", "abandon"]),
}).annotate({
  identifier: "OperationRecover",
  description: "`retry` reruns the step that needs attention, `abandon` cancels the rest.",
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
    "Why a run ended. `crash` and `oom` are exits of its own, which alloco restarts after; `planned_stop` is alloco's, `manual_stop` someone's outside alloco, `engine_restart` the engine's going down; `unknown` when alloco was down to see it.",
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
  description:
    "One inspected container run of a unit. `exitedAt` and `cause` are `null` while it runs. `hasLogs`: the console recorded where this run's output starts, so `/runs/:runId/logs` can read it back while the console still keeps it. `firstSeq`: the console `seq` that output starts at, `null` when not recorded; a run's output ends where the next run's starts.",
});
export type UnitRun = typeof UnitRun.Type;

export const RunLogs = Schema.Struct({
  lines: Schema.Array(ConsoleLine),
  truncated: Schema.Boolean,
  available: Schema.Boolean,
}).annotate({
  identifier: "RunLogs",
  description:
    "The newest console lines of one run, oldest first. `truncated`: earlier lines of the run were cut by the limit or have aged out. `available`: `false` when the run printed something the console no longer keeps, or never recorded where it started.",
});
export type RunLogs = typeof RunLogs.Type;

export const UnitRunList = Schema.Struct({
  cursor: Cursor,
  runs: Schema.Array(UnitRun),
  nextBefore: Schema.NullOr(Ids.RunId),
}).annotate({
  identifier: "UnitRunList",
  description:
    "Newest first: a run ended by `crash` or `oom` followed by a newer run is a restart alloco made. `nextBefore`, passed as `before`, reads on; `null` when nothing older is left.",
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
  description:
    "What runs on a hold right now: the server's own container, or an operation step's worker (install, update, restore) borrowing it while the server is stopped.",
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
    "CPU and memory held against an organisation's budget from server start until its stop is confirmed. `ownerOperationId` keeps the hold across operation steps; `users` may be empty between them. `unitId` is `null` when no server owns the hold.",
});
export type BudgetHold = typeof BudgetHold.Type;

export const OrganisationUsage = Schema.Struct({
  organisationId: Ids.OrgId,
  budget: Budget,
  held: Schema.Struct({ cpuMillis: Count, memoryMiB: Count, diskMiB: Count }).annotate({
    identifier: "Held",
    description:
      "What the organisation holds right now, rounded up: its holds' CPU and memory, and its volumes' disk caps. Counted even when a budget axis is unlimited.",
  }),
  free: Schema.Struct({
    cpuMillis: Schema.NullOr(Schema.Int),
    memoryBytes: Schema.NullOr(Schema.Int),
    diskBytes: Schema.NullOr(Schema.Int),
  }).annotate({
    identifier: "Free",
    description:
      "Exact remaining headroom on each capped budget axis (millicores and bytes): negative when over budget, `null` when unlimited.",
  }),
  holds: Schema.Array(BudgetHold),
}).annotate({
  identifier: "OrganisationUsage",
  description:
    "Current budget holds for one organisation: what new starts and resource increases are admitted against.",
});
export type OrganisationUsage = typeof OrganisationUsage.Type;

export const OrganisationUsageSnapshot = Schema.Struct({
  cursor: Cursor,
  usage: OrganisationUsage,
}).annotate({ identifier: "OrganisationUsageSnapshot" });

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
}).annotate({ identifier: "MetricSample", description: "One sample of the live hour." });
export type MetricSample = typeof MetricSample.Type;

export const MetricRollup = Schema.Struct({
  bucket: Schema.DateTimeUtcFromString,
  cpuNanos: Count,
  memoryBytesMax: Count,
  rxBytes: Count,
  txBytes: Count,
  readBytes: Count,
  writtenBytes: Count,
}).annotate({ identifier: "MetricRollup", description: "One minute, kept for 7 days." });
export type MetricRollup = typeof MetricRollup.Type;

export const UnitMetrics = Schema.Struct({
  unitId: Ids.UnitId,
  samples: Schema.Array(MetricSample),
  rollups: Schema.Array(MetricRollup),
}).annotate({ identifier: "UnitMetrics", description: "Oldest first." });
export type UnitMetrics = typeof UnitMetrics.Type;

export const UnitMetricsSnapshot = Schema.Struct({
  cursor: Cursor,
  metrics: UnitMetrics,
}).annotate({ identifier: "UnitMetricsSnapshot" });
