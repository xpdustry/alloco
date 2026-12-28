import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import { Actor, Budget, Scope } from "./Access.ts";
import type * as Catalog from "./Catalog.ts";
import { ConsoleLine } from "./Console.ts";
import { Conflict, NotFound, ValidationProblem } from "./Errors.ts";
import {
  Cursor,
  cursorList,
  cursorPage,
  cursorSnapshot,
  EventScope,
  OperationState,
  StepState,
  UnitState,
} from "./Events.ts";
import * as Ids from "./Ids.ts";
import { Name, Ownership, Revision, listingChoices } from "./Scalars.ts";

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Amount = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
const PositiveBytes = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
);
const ContainerIdNumber = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: 2_147_483_647 }),
).annotate({ description: "UID or GID inside the container namespace." });
export const ContainerUid = Schema.Int.pipe(Schema.refine(Ownership.isContainerUid)).annotate({
  identifier: "ContainerUid",
});
export const ContainerGid = Schema.Int.pipe(Schema.refine(Ownership.isContainerGid)).annotate({
  identifier: "ContainerGid",
});
const Target = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)).annotate({
  description: "Absolute, normalized path inside the container.",
});

export const VolumeMounter = Schema.Struct({
  unitId: Ids.UnitId,
  unitName: Schema.String,
  target: Schema.String,
  readOnly: Schema.Boolean,
}).annotate({ identifier: "VolumeMounter", description: "Unit mounting this volume." });
export type VolumeMounter = typeof VolumeMounter.Type;

export const VolumeAllocation = Schema.Struct({
  id: Ids.AllocationId,
  quota: Schema.NullOr(Schema.Literals(["hard", "soft"])),
  createdAt: Schema.DateTimeUtcFromString,
}).annotate({
  identifier: "VolumeAllocation",
  description:
    "Backing directory allocation for a volume. `quota` is `null` until prepared: `hard` uses kernel project quotas, and `soft` checks walked directory usage on startup.",
});
export type VolumeAllocation = typeof VolumeAllocation.Type;

const INCLUDE_MANAGED_FILES =
  "Include managed files in this volume's backups. They may contain secret values that anyone who downloads a backup can read. Disabling this does not change existing backups.";

export const BackupsSkipped = Schema.Literals(["not_needed", "elsewhere"]).annotate({
  identifier: "BackupsSkipped",
  description:
    "Why a volume has no backup policy on purpose. `not_needed`: nobody needs its data back. `elsewhere`: something other than Alloco copies its data. Node Health does not report such a volume.",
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
        description: "Whether a restore still holds the volume, so nothing else can change it.",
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
    "Persistent project volume capped at `capBytes` against the organisation disk budget. `ownerUid` and `ownerGid` remain `null` until claimed by the first server that mounts the volume.",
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

export const VolumeList = cursorList("VolumeList", "volumes", Volume);

export const VolumeSnapshot = cursorSnapshot("VolumeSnapshot", "volume", Volume);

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
      "Creates a project volume. When `ownerUid` and `ownerGid` are omitted, ownership is set automatically by the first server that mounts it.",
  });
export type VolumeCreate = typeof VolumeCreate.Type;

export const VolumeCapUpdate = Schema.Struct({
  capBytes: PositiveBytes,
  revision: Revision,
}).annotate({
  identifier: "VolumeCapUpdate",
  description:
    "Updates the volume size cap. Rejected if below current usage or above the remaining organisation disk budget.",
});
export type VolumeCapUpdate = typeof VolumeCapUpdate.Type;

export const VolumeBackupPolicyUpdate = Schema.Struct({
  backupPolicyId: Schema.NullOr(Ids.BackupPolicyId),
  backupsSkipped: Schema.optionalKey(
    Schema.NullOr(BackupsSkipped).annotate({
      description:
        "Why the volume has no backup policy on purpose. Requires a `null` `backupPolicyId`. Omit to leave unchanged. Attaching a policy clears it.",
    }),
  ),
  includeManagedFiles: Schema.optionalKey(
    Schema.Boolean.annotate({
      description: `${INCLUDE_MANAGED_FILES} \`true\` requires \`secrets.manage\` on the project. Omit to leave unchanged.`,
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
    description:
      "Attaches an organisation backup policy to the volume, or pass `null` to detach. With `null`, `backupsSkipped` records why the volume needs none from Alloco.",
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

export const VolumeUsageSnapshot = cursorSnapshot("VolumeUsageSnapshot", "usage", VolumeUsage);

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
    "Declarative file rewritten by alloco before each start, expanding `{{NAME}}` from variables and built-ins (`\\{{` escapes literal `{{`). Targets inside a volume persist there; other targets are mounted read-only and require memory-backed storage if they contain secrets. `content` stores the unrendered template. Modes are `0755`/`0644` normally and `0500`/`0400` when rendering a secret.",
});
export type ManagedFile = typeof ManagedFile.Type;

export const ManagedFileList = cursorList("ManagedFileList", "files", ManagedFile);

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
  description:
    "Updates a managed file. Send the last read `revision`; returns `stale_revision` if the file changed concurrently.",
});
export type ManagedFileUpdate = typeof ManagedFileUpdate.Type;

export const ManagedFilePreviewRequest = Schema.Struct({
  content: Schema.String,
}).annotate({
  identifier: "ManagedFilePreviewRequest",
  description: "Draft template content to preview without saving.",
});
export type ManagedFilePreviewRequest = typeof ManagedFilePreviewRequest.Type;

export const ManagedFilePreview = Schema.Struct({
  content: Schema.String,
  containsSecret: Schema.Boolean.annotate({
    description: "True when the template references a secret variable (masked in `content`).",
  }),
}).annotate({
  identifier: "ManagedFilePreview",
  description:
    "Preview of the rendered template with secret values masked. Does not save changes. Project variables require `settings.read` on the project. Secret values are not read during preview, so runtime errors from secret contents (such as multi-line secrets) are only caught on start.",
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
    "Format-preserving configuration keys applied to a target file before every server start.",
});
export type KeyPatch = typeof KeyPatch.Type;

export const KeyPatchList = cursorList("KeyPatchList", "patches", KeyPatch);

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
    "Creates (`revision: null`) or updates (matching `revision`) a key patch for one file. Returns `key_patch_conflict` on concurrent changes. Secret variables are not allowed.",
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
    "Result of a power action. Starts proceed asynchronously; follow `unit.state` events for progress. On `start` or `restart`, `runId` identifies the newly opened or already-running run, or `null` if the run has not opened yet.",
});
export type PowerActionResult = typeof PowerActionResult.Type;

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
  description: "RFC 9457 error detail recorded when an operation fails due to a refusal.",
});
export type OperationProblem = typeof OperationProblem.Type;

export const OperationProgress = Schema.Struct({ done: Count, total: Count }).annotate({
  identifier: "OperationProgress",
  description: "Processed byte count out of total expected bytes.",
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
  description:
    "Operation detail only. The next obligation and available decisions describe the committed phase. Authorization is checked on recovery. Up to 32 recent transitions in commit order.",
});
export type OperationMachine = typeof OperationMachine.Type;

export const Operation = Schema.Struct({
  machine: Schema.optionalKey(OperationMachine),
  id: Ids.OperationId,
  kind: Schema.String,
  actor: Actor,
  state: OperationState,
  scope: EventScope,
  volumeId: Schema.optionalKey(
    Ids.VolumeId.annotate({ description: "The volume that a backup or restore works on." }),
  ),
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
    "Durable multi-step background operation. `needs_attention` waits for operator recovery. Failed operations may include structured details in `problem`. `outputCursor` points to the latest `<step>:<attempt>` with readable output, or `null` if none exists or is inaccessible. `progress` is included only on single-operation reads during running compressions.",
});
export type Operation = typeof Operation.Type;

export const OperationSnapshot = cursorSnapshot("OperationSnapshot", "operation", Operation);

export const Place = Schema.Union([Scope, Schema.Literal("node")]).annotate({
  identifier: "Place",
  description:
    "Filter scope: `org:<id>` includes its projects and units, `project:<id>` includes its units, `unit:<id>` targets one unit, and `node` targets node-level resources.",
});
export type Place = typeof Place.Type;

export const MAX_PAGE_LIMIT = 200;

export const OperationList = cursorPage(
  "OperationList",
  "operations",
  Operation,
  Ids.OperationId,
  "Operations visible to the caller, newest first. Pass `nextBefore` as `before` to fetch older operations; `null` means there are no more.",
);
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
    "Redacted worker output from the step's latest attempt. `exitCode` is `null` if the step timed out.",
});
export type OperationOutput = typeof OperationOutput.Type;

export const OperationLog = Schema.Struct({
  cursor: Cursor,
  entries: Schema.Array(OperationOutput),
  outputCursor: Schema.NullOr(OperationOutputCursor),
}).annotate({
  identifier: "OperationLog",
  description:
    "Worker output entries after `after` (`<step>:<attempt>`) in step order. Pass `outputCursor` as `after` to poll for new output and retries.",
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
    "Reason a container run exited. `crash` and `oom` trigger automatic restarts. `planned_stop` was initiated by alloco. `engine_restart` means the node restarted. `unknown` means the engine lost how it ended: it was down then, or the container was removed or started again outside alloco. Only older runs have `manual_stop`, a stop outside alloco.",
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
    "Container run record. `exitedAt` and `cause` are `null` while running. `hasLogs` is true when console output start markers were recorded for `/runs/:runId/logs`. `firstSeq` is the starting console sequence number (`null` if unrecorded).",
});
export type UnitRun = typeof UnitRun.Type;

export const RunLogs = Schema.Struct({
  lines: Schema.Array(ConsoleLine),
  truncated: Schema.Boolean,
  available: Schema.Boolean,
}).annotate({
  identifier: "RunLogs",
  description:
    "Most recent console lines for a run, oldest first. `truncated` means earlier lines were omitted due to the limit or retention window. `available` is `false` when the run's logs have aged out or had no start marker.",
});
export type RunLogs = typeof RunLogs.Type;

export const UnitRunList = cursorPage(
  "UnitRunList",
  "runs",
  UnitRun,
  Ids.RunId,
  "Container runs ordered newest first. A `crash` or `oom` run followed by a newer run indicates an automatic restart. Pass `nextBefore` as `before` to fetch older runs; `null` means there are no more.",
);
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
    "Active consumer of a budget hold: the unit's runtime container, or an operation worker container (install, update, restore) borrowing it while the unit is stopped.",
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
    "CPU and memory reservation against an organisation's budget, held from server start until stop is confirmed. `ownerOperationId` retains the hold across operation steps (so `users` may be empty between steps). `unitId` is `null` for non-unit holds.",
});
export type BudgetHold = typeof BudgetHold.Type;

export const OrganisationUsage = Schema.Struct({
  organisationId: Ids.OrgId,
  budget: Budget,
  held: Schema.Struct({ cpuMillis: Count, memoryMiB: Count, diskMiB: Count }).annotate({
    identifier: "Held",
    description:
      "Total resources currently reserved by active holds (CPU and memory) and volume caps (disk), rounded up. Reported even when a budget axis is unlimited.",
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
    "Active resource reservations for an organisation used to admit new starts and limit increases.",
});
export type OrganisationUsage = typeof OrganisationUsage.Type;

export const OrganisationUsageSnapshot = cursorSnapshot(
  "OrganisationUsageSnapshot",
  "usage",
  OrganisationUsage,
);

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
  description: "High-resolution metric sample from the last hour.",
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
  description: "Per-minute metric rollup retained for 7 days.",
});
export type MetricRollup = typeof MetricRollup.Type;

export const UnitMetrics = Schema.Struct({
  unitId: Ids.UnitId,
  samples: Schema.Array(MetricSample),
  rollups: Schema.Array(MetricRollup),
}).annotate({
  identifier: "UnitMetrics",
  description: "Unit resource metrics ordered oldest first.",
});
export type UnitMetrics = typeof UnitMetrics.Type;

export const UnitMetricsSnapshot = cursorSnapshot("UnitMetricsSnapshot", "metrics", UnitMetrics);

const isOperationId = Schema.is(Ids.OperationId);
const awaitsRestart = (unit: Catalog.Unit, reason?: Catalog.PendingRestartReason) =>
  unit.config?.pendingRestart === true &&
  (reason === undefined || unit.config.pendingRestartReasons.includes(reason));

const FINISHED_STATES: ReadonlySet<string> = new Set([
  "done",
  "failed",
  "cancelled",
  "needs_attention",
]);

export const OperationWaits = {
  FINISHED: FINISHED_STATES,
  operationNamed: (answer: unknown) => {
    if (Predicate.hasProperty(answer, "operationId") && isOperationId(answer.operationId)) {
      return Option.some(answer.operationId);
    }
    return Predicate.hasProperty(answer, "id") && isOperationId(answer.id)
      ? Option.some(answer.id)
      : Option.none();
  },
  awaitsRestart,
  awaitingRestart: (units: ReadonlyArray<Catalog.Unit>, reason: Catalog.PendingRestartReason) =>
    Arr.filter(units, (unit) => awaitsRestart(unit, reason)),
};
