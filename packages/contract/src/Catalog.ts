import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as Struct from "effect/Struct";

import { builtImage } from "./Builds.ts";
import { UNIT_CAPABILITIES } from "./Capabilities.ts";
import { Cursor, OperationState, UnitState } from "./Events.ts";
import * as Ids from "./Ids.ts";
import { ContainerGid, ContainerUid } from "./Runtime.ts";
import { Name, Port, Revision, listingChoices } from "./Scalars.ts";
import * as VariableValues from "./VariableValues.ts";

export const LookName = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9 -]{0,31}$/u, {
    message:
      "must use lowercase letters, digits, spaces, or dashes, start with a letter, and be at most 32 characters",
  }),
).annotate({ identifier: "LookName" });

export const ProjectLook = Schema.Struct({ icon: LookName, color: LookName }).annotate({
  identifier: "ProjectLook",
});
export type ProjectLook = typeof ProjectLook.Type;

export const Project = Schema.Struct({
  id: Ids.ProjectId,
  organisationId: Ids.OrgId,
  name: Name,
  look: Schema.NullOr(ProjectLook)
    .annotate({
      description: "Custom panel icon and color, or `null` for default.",
    })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  subnet: Schema.String,
  revision: Revision,
  createdAt: Schema.DateTimeUtcFromString,
}).annotate({
  identifier: "Project",
  description: "Group of units sharing a private `/24` bridge network.",
});
export type Project = typeof Project.Type;

/**
 * Per-unit resource limit bounds. runc cannot start in less than 6 MiB and treats 0 or negative
 * values as unlimited; upper bounds keep byte and quota math within safe integers.
 */
export const LIMIT_BOUNDS = {
  cpuMillis: { min: 10, max: 1_000_000 },
  memoryMiB: { min: 6, max: 1024 * 1024 * 1024 },
  pidsLimit: { min: 1, max: 4096 },
} as const;

const between = (bounds: { readonly min: number; readonly max: number }) =>
  Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(bounds.min),
    Schema.isLessThanOrEqualTo(bounds.max),
  );

export const UnitLimits = Schema.Struct({
  cpuMillis: between(LIMIT_BOUNDS.cpuMillis),
  memoryMiB: between(LIMIT_BOUNDS.memoryMiB),
  pidsLimit: between(LIMIT_BOUNDS.pidsLimit),
}).annotate({
  identifier: "UnitLimits",
});
export type UnitLimits = typeof UnitLimits.Type;

export const DEFAULT_LIMITS: UnitLimits = { cpuMillis: 1000, memoryMiB: 1024, pidsLimit: 512 };

export const UnitKind = Schema.Literals(["app", "game"])
  .annotate({
    identifier: "UnitKind",
    description: "`app` volumes start with image files; `game` volumes start empty.",
  })
  .pipe(listingChoices);
export type UnitKind = typeof UnitKind.Type;

export const WantedState = Schema.Literals(["running", "stopped"]).annotate({
  identifier: "WantedState",
});
export type WantedState = typeof WantedState.Type;

export const TmpfsPath = Schema.String.check(
  Schema.isPattern(/^\/(?:(?!\.\.?(?:\/|$))[^/\0]+(?:\/(?!\.\.?(?:\/|$))[^/\0]+)*)$/u, {
    message: "must be an absolute, normalized path below /",
  }),
  Schema.isMaxLength(4096),
).annotate({ identifier: "TmpfsPath" });

export const TmpfsModeOctal = Schema.String.check(
  Schema.isPattern(/^[01][0-7]{3}$/u, {
    message: 'must be a 4-digit octal mode like "0755" or "1777"',
  }),
).annotate({ identifier: "TmpfsModeOctal" });

const UnitTmpfs = Schema.Struct({
  path: TmpfsPath,
  sizeMiB: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_536 })),
  mode: TmpfsModeOctal,
}).annotate({
  identifier: "UnitTmpfs",
  description: "Extra in-memory writable directory mounted on the container.",
});

export { UNIT_CAPABILITIES };

export const UnitCapability = Schema.Literals(UNIT_CAPABILITIES)
  .annotate({
    identifier: "UnitCapability",
  })
  .pipe(listingChoices);
export type UnitCapability = typeof UnitCapability.Type;

const MiB = 1024 * 1024;

const SHM_BOUNDS = { min: MiB, max: LIMIT_BOUNDS.memoryMiB.max * MiB } as const;

export const READINESS_BOUNDS = {
  intervalSeconds: { min: 1, max: 60 },
  probeTimeoutSeconds: { min: 1, max: 30 },
  timeoutSeconds: { min: 5, max: 3600 },
} as const;

export const READINESS_DEFAULTS = { intervalSeconds: 2, probeTimeoutSeconds: 2 } as const;

const ReadinessTimeout = Schema.optionalKey(between(READINESS_BOUNDS.timeoutSeconds));
const readinessPacing = {
  intervalSeconds: Schema.optionalKey(between(READINESS_BOUNDS.intervalSeconds)),
  probeTimeoutSeconds: Schema.optionalKey(between(READINESS_BOUNDS.probeTimeoutSeconds)),
  timeoutSeconds: ReadinessTimeout,
};

const ReadinessPath = Schema.String.check(
  Schema.isPattern(/^\/[\x21-\x7e]*$/u, {
    message: "must start with / and cannot contain spaces or control characters",
  }),
  Schema.isMaxLength(2048),
);

export const UnitReadiness = Schema.Union([
  Schema.Struct({ type: Schema.Literal("running") }),
  Schema.Struct({ type: Schema.Literal("tcp"), port: Port, ...readinessPacing }),
  Schema.Struct({
    type: Schema.Literal("http"),
    port: Port,
    path: ReadinessPath,
    expectedStatus: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 200, maximum: 599 })).annotate({
        description:
          "Expected HTTP status (200 to 599). Ignores 1xx and does not follow redirects.",
      }),
    ),
    ...readinessPacing,
  }),
  Schema.Struct({ type: Schema.Literal("docker"), timeoutSeconds: ReadinessTimeout }),
  Schema.Struct({
    type: Schema.Literal("console"),
    doneLine: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)),
    timeoutSeconds: ReadinessTimeout,
  }),
])
  .annotate({
    identifier: "UnitReadiness",
    description: `Startup readiness check for \`startsAfter\`. \`running\` passes on start; \`tcp\` connects to \`port\`; \`http\` sends GET \`path\` on \`port\` (2xx/3xx if \`expectedStatus\` omitted); \`docker\` waits for healthy \`HEALTHCHECK\`; \`console\` waits for \`doneLine\`. TCP/HTTP probes run every \`intervalSeconds\` (default ${READINESS_DEFAULTS.intervalSeconds}s) with \`probeTimeoutSeconds\` (default ${READINESS_DEFAULTS.probeTimeoutSeconds}s). On \`timeoutSeconds\` (default from node start settings), an alert is raised, dependents start anyway and waiting deploys fail.`,
  })
  .pipe(listingChoices);
export type UnitReadiness = typeof UnitReadiness.Type;

const ProcessUser = Schema.Struct({ uid: ContainerUid, gid: ContainerGid });
const ResolvedUser = Schema.Struct({ uid: Schema.Int, gid: Schema.Int });

export const UnitProcess = Schema.Struct({
  image: Schema.String,
  buildId: Schema.NullOr(Ids.BuildId),
  imageDigest: Schema.String,
  user: Schema.NullOr(ProcessUser),
  runsAs: ResolvedUser,
  entrypoint: Schema.String.pipe(Schema.Array, Schema.NullOr),
  cmd: Schema.String.pipe(Schema.Array, Schema.NullOr),
  workingDir: Schema.NullOr(Schema.String),
  console: Schema.Boolean,
  stopGraceSeconds: Schema.NullOr(Schema.Int),
  tmpfs: Schema.Array(UnitTmpfs),
  capAdd: Schema.Array(UnitCapability),
  shmSizeBytes: Schema.NullOr(Schema.Int),
  readiness: UnitReadiness,
}).annotate({
  identifier: "UnitProcess",
  description:
    "Saved process config. `imageDigest` is pinned for `image` or `buildId`. `null` on `user`, `entrypoint`, `cmd`, `workingDir` or `shmSizeBytes` uses defaults; `runsAs` is the effective UID/GID.",
});
export type UnitProcess = typeof UnitProcess.Type;

export const UnitMount = Schema.Struct({
  volumeId: Ids.VolumeId,
  volumeName: Name,
  target: Schema.String,
  readOnly: Schema.Boolean,
}).annotate({ identifier: "UnitMount" });
export type UnitMount = typeof UnitMount.Type;

export const PendingRestartReason = Schema.Literals([
  "image",
  "process",
  "variables",
  "mounts",
  "ports",
  "files",
  "limits_live_failed",
]).annotate({
  identifier: "PendingRestartReason",
  description:
    "Why the running container differs from saved config. `limits_live_failed` means the runtime rejected a live limit update.",
});
export type PendingRestartReason = typeof PendingRestartReason.Type;

export const RestartNote = Schema.Struct({
  code: Schema.Literal("tmp_size_stale"),
  paths: Schema.Array(Schema.String),
  sizeMiB: Schema.Int,
  nextSizeMiB: Schema.Int,
}).annotate({
  identifier: "RestartNote",
  description:
    "Deferred restart notice without setting `pendingRestart`. `tmp_size_stale` means `/tmp`, `/var/tmp` and default `/dev/shm` keep `sizeMiB` until restart resizes them to `nextSizeMiB`.",
});
export type RestartNote = typeof RestartNote.Type;

export const UnitRollback = Schema.Struct({
  watchSeconds: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 600 })).annotate({
    description:
      "How long the new image must run once it is ready before the deploy succeeds. It must not crash, and must keep passing its readiness check unless that is a console line.",
  }),
  backups: Schema.Boolean.annotate({
    description:
      "Whether each deploy first backs up the writable volumes, which pauses the servers that write to them. The last 3 are kept.",
  }),
}).annotate({
  identifier: "UnitRollback",
  description:
    "A deploy goes back to the previous image once if the new one cannot start, crashes, is not ready in time or stops passing its readiness check. Volumes keep what the new image wrote.",
});
export type UnitRollback = typeof UnitRollback.Type;

export const UnitConfig = Schema.Struct({
  process: Schema.NullOr(UnitProcess),
  pinnedRecipeRevisionId: Schema.NullOr(Ids.RecipeRevisionId),
  mounts: Schema.Array(UnitMount),
  pendingRestart: Schema.Boolean,
  pendingRestartReasons: Schema.Array(PendingRestartReason),
  restartNotes: Schema.Array(RestartNote),
  rollback: Schema.NullOr(UnitRollback),
}).annotate({
  identifier: "UnitConfig",
  description:
    "Saved config. `process` is `null` until saved and pinned. `pendingRestart` is true when running differs from saved.",
});
export type UnitConfig = typeof UnitConfig.Type;

export const UnitSetup = Schema.Struct({
  operationId: Ids.OperationId,
  state: OperationState,
  error: Schema.NullOr(Schema.String),
  at: Schema.DateTimeUtcFromString,
}).annotate({
  identifier: "UnitSetup",
  description:
    "Initial setup status, cleared on success or run. On failure, `error` explains why (`null` without `settings.read`).",
});

const UnitReadinessProbe = Schema.Struct({
  at: Schema.DateTimeUtcFromString,
  ok: Schema.Boolean,
  detail: Schema.String,
}).annotate({
  identifier: "UnitReadinessProbe",
  description: "Last readiness probe outcome before ready.",
});

/** The `cause` of a server that waits for a restore, and starts again once its volume is whole. */
export const STOPPED_FOR_RESTORE = "Stopped for a restore.";

export const UnitRuntime = Schema.Struct({
  console: Schema.optionalKey(
    Schema.Boolean.annotate({
      description: "Whether the running container has stdin open. Omitted when unknown.",
    }),
  ),
  cause: Schema.NullOr(Schema.String),
  runId: Schema.NullOr(Ids.RunId),
  startedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  observedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  ready: Schema.Boolean,
  readyAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  readyLate: Schema.Boolean,
  readinessProbe: Schema.NullOr(UnitReadinessProbe),
  deployId: Schema.NullOr(Ids.OperationId),
}).annotate({
  identifier: "UnitRuntime",
  description:
    "Latest observed state. `ready` turns true at `readyAt` until exit. `readyLate` is true past readiness timeout while still running. `deployId` is `null` if the image was not set by a deploy.",
});

export const Unit = Schema.Struct({
  id: Ids.UnitId,
  projectId: Ids.ProjectId,
  name: Name,
  kind: UnitKind,
  recipeId: Schema.NullOr(Ids.RecipeId),
  bridgeIp: Schema.String,
  limits: UnitLimits,
  wantedState: WantedState,
  observedState: Schema.NullOr(UnitState),
  runtime: UnitRuntime,
  setup: Schema.NullOr(UnitSetup),
  config: Schema.NullOr(UnitConfig),
  startsAfter: Schema.Array(Ids.UnitId),
  revision: Revision,
  createdAt: Schema.DateTimeUtcFromString,
}).annotate({
  identifier: "Unit",
  description:
    "Server container with a static IP on its project bridge. `config` is `null` without `settings.read`.",
});
export type Unit = typeof Unit.Type;

/** The recipe tile's top-level icon, without parsing the entire recipe. */
export const recipeIcon = (yaml: string) => /^icon:\s*["']?([\w-]+)/mu.exec(yaml)?.[1] ?? null;

export const FleetUnit = Schema.Struct({
  ...Struct.pick(Unit.fields, [
    "id",
    "projectId",
    "name",
    "kind",
    "recipeId",
    "limits",
    "wantedState",
    "observedState",
    "startsAfter",
  ]),
  setup: Schema.NullOr(Schema.Struct({ state: OperationState })),
  runtime: Schema.Struct(Struct.pick(UnitRuntime.fields, ["cause", "runId"])),
  icon: Schema.NullOr(Schema.String),
}).annotate({ identifier: "FleetUnit" });
export type FleetUnit = typeof FleetUnit.Type;

export const Fleet = Schema.Struct({
  cursor: Cursor,
  canCreateProject: Schema.Boolean,
  projects: Schema.Array(
    Schema.Struct({
      project: Project,
      canCreate: Schema.Boolean,
      canCustomize: Schema.Boolean,
      canDelete: Schema.Boolean,
      units: Schema.Array(FleetUnit),
    }),
  ),
}).annotate({
  identifier: "Fleet",
  description: "Visible projects, servers and caller creation permissions.",
});
export type Fleet = typeof Fleet.Type;

export const FleetList = Schema.Struct({
  cursor: Cursor,
  fleets: Schema.Array(
    Schema.Struct({ organisationId: Ids.OrgId, ...Struct.omit(Fleet.fields, ["cursor"]) }),
  ),
}).annotate({ identifier: "FleetList" });

export const Protocol = Schema.Literals(["tcp", "udp"])
  .annotate({ identifier: "Protocol" })
  .pipe(listingChoices);
export type Protocol = typeof Protocol.Type;

export const UnitPort = Schema.Struct({
  id: Ids.PortId,
  unitId: Ids.UnitId,
  containerPort: Port,
  protocol: Protocol,
  http: Schema.Boolean,
  hostPort: Schema.NullOr(Port),
  createdAt: Schema.DateTimeUtcFromString,
}).annotate({
  identifier: "UnitPort",
  description: "Container port. Setting `hostPort` publishes it from the organisation's ranges.",
});
export type UnitPort = typeof UnitPort.Type;

export const ShareGroup = Schema.Struct({
  name: Name,
  gid: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2_147_483_647 })),
}).annotate({ identifier: "ShareGroup" });
export type ShareGroup = typeof ShareGroup.Type;

export const RecipeRevisionSummary = Schema.Struct({
  id: Ids.RecipeRevisionId,
  recipeId: Ids.RecipeId,
  number: Revision,
  hash: Schema.String,
  createdAt: Schema.DateTimeUtcFromString,
}).annotate({
  identifier: "RecipeRevisionSummary",
  description: "Recipe revision metadata without YAML.",
});
export type RecipeRevisionSummary = typeof RecipeRevisionSummary.Type;

export const RecipeRevision = Schema.Struct({
  ...RecipeRevisionSummary.fields,
  yaml: Schema.String,
}).annotate({
  identifier: "RecipeRevision",
});
export type RecipeRevision = typeof RecipeRevision.Type;

export const Recipe = Schema.Struct({
  id: Ids.RecipeId,
  slug: Schema.String,
  name: Name,
  shareGroups: Schema.Array(ShareGroup),
  builtIn: Schema.Boolean.annotate({
    description:
      "Kept after edits. Built-in updates apply while latest YAML matches shipped version.",
  }),
  latestRevision: RecipeRevision,
  revision: Revision,
  createdAt: Schema.DateTimeUtcFromString,
}).annotate({ identifier: "Recipe" });
export type Recipe = typeof Recipe.Type;

export const VariableKey = Schema.String.check(
  Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u, {
    message: "Expected a variable name: up to 128 letters, digits and _, not starting with a digit",
  }),
).annotate({ identifier: "VariableKey" });

export const VariableKind = Schema.Literals(["value", "secret"])
  .annotate({
    identifier: "VariableKind",
  })
  .pipe(listingChoices);
export type VariableKind = typeof VariableKind.Type;

/**
 * Escaped wire representation of a variable value: decoding yields the stored/container value,
 * and encoding restores the escaped wire form. `${{` is reserved; `$${{` escapes a literal `${{`.
 */
export const VariableValue = Schema.String.check(Schema.isMaxLength(65_536))
  .pipe(
    Schema.decodeTo(
      Schema.String.check(
        Schema.makeFilter(
          (value) => !value.includes("\0") || "A variable cannot contain a NUL byte.",
        ),
      ),
      SchemaTransformation.transformEffect({
        decode: (written: string, options) => {
          const stored = VariableValues.unescape(written);
          return stored === undefined
            ? Effect.fail(
                new SchemaIssue.InvalidValue(
                  { message: VariableValues.RESERVED_REFUSAL },
                  written,
                  options,
                ),
              )
            : Effect.succeed(stored);
        },
        encode: (stored: string) => Effect.succeed(VariableValues.escape(stored)),
      }),
    ),
  )
  .annotate({
    identifier: "VariableValue",
    description:
      "`${{` is reserved; escape it as `$${{` (of two or more `$` before `{{`, one is removed). Responses return the escaped form.",
  });

export const Variable = Schema.Struct({
  id: Ids.VariableId,
  key: VariableKey,
  kind: VariableKind,
  value: Schema.NullOr(VariableValue),
  unmasked: Schema.optionalKey(Schema.Literals(["short", "long"])).annotate({
    description:
      "Set on secrets logs may show: `short` (too short or repetitive) or `long` (too many or too long to mask every form).",
  }),
  revision: Revision,
  createdAt: Schema.DateTimeUtcFromString,
}).annotate({
  identifier: "Variable",
  description: "`value` is `null` for secrets.",
});
export type Variable = typeof Variable.Type;

export const GENERATED_LENGTH = { minimum: 16, maximum: 256 } as const;
export const GENERATED_LENGTH_DEFAULT = 32;

export const VariableEdit = Schema.Union([
  Schema.Struct({ op: Schema.Literal("keep"), key: VariableKey }),
  Schema.Struct({
    op: Schema.Literal("set"),
    key: VariableKey,
    kind: VariableKind,
    value: VariableValue,
    revision: Schema.NullOr(Revision),
  }),
  Schema.Struct({
    op: Schema.Literal("generate"),
    key: VariableKey,
    length: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween(GENERATED_LENGTH)).annotate({
        description: `Letters and digits (default from recipe, or ${GENERATED_LENGTH_DEFAULT}).`,
      }),
    ),
    revision: Schema.NullOr(Revision),
  }),
  Schema.Struct({ op: Schema.Literal("remove"), key: VariableKey, revision: Revision }),
])
  .annotate({
    identifier: "VariableEdit",
    description:
      "`keep` leaves unchanged. `set` writes a value. `generate` stores a random secret without returning it. `remove` deletes. Pass read `revision`, or `null` to create; mismatches fail the whole edit with `stale_revision`.",
  })
  .pipe(listingChoices);
export type VariableEdit = typeof VariableEdit.Type;

export const RevealedSecret = Schema.Struct({ value: Schema.String }).annotate({
  identifier: "RevealedSecret",
  description: "Secret plaintext, audited in Activity.",
});
export type RevealedSecret = typeof RevealedSecret.Type;

export const MAX_VARIABLE_EDITS = 256;

export const VariableEdits = Schema.Struct({
  edits: Schema.Array(VariableEdit).check(Schema.isMaxLength(MAX_VARIABLE_EDITS)),
}).annotate({ identifier: "VariableEdits", description: "Each key can appear at most once." });
export type VariableEdits = typeof VariableEdits.Type;

export const HealthStatus = Schema.Literals(["pass", "degraded", "report", "unknown"]).annotate({
  identifier: "HealthStatus",
  description: "`unknown` means the check could not run recently; `found` holds the last result.",
});
export type HealthStatus = typeof HealthStatus.Type;

export const HealthVolume = Schema.Struct({
  id: Ids.VolumeId,
  name: Schema.String,
  projectId: Ids.ProjectId,
  projectName: Schema.String,
  organisationId: Ids.OrgId,
  servers: Schema.Array(Schema.Struct({ id: Ids.UnitId, name: Schema.String })),
  action: Schema.optionalKey(
    Schema.Literals(["choose_backup_policy", "check_backups"]).annotate({
      description:
        "`choose_backup_policy`: attach a policy or skip backups. `check_backups`: inspect failed backups or restore.",
    }),
  ),
  note: Schema.optionalKey(Schema.String),
}).annotate({
  identifier: "HealthVolume",
});
export type HealthVolume = typeof HealthVolume.Type;

const MeasuredBytes = Schema.NullOr(Schema.Finite);

export const HealthStorage = Schema.Struct({
  availableBytes: Schema.Finite,
  totalBytes: Schema.Finite,
  neededBytes: Schema.Finite,
  volumeBytes: MeasuredBytes,
  largestVolumes: Schema.Array(Schema.Struct({ volume: HealthVolume, bytes: Schema.Finite })),
  buildCacheBytes: MeasuredBytes,
  imageBytes: MeasuredBytes,
  backupBytes: MeasuredBytes,
  otherBytes: MeasuredBytes,
}).annotate({
  identifier: "HealthStorage",
  description:
    "Volume filesystem usage in bytes. `neededBytes` is how much more must be free to pass. `imageBytes` counts downloaded images; unpacked files are in `otherBytes`. `null` if unknown; 0 if on another disk.",
});
export type HealthStorage = typeof HealthStorage.Type;

export const HealthStep = Schema.Union([
  Schema.Struct({ text: Schema.String }),
  Schema.Struct({ command: Schema.String }),
  Schema.Struct({ heading: Schema.String }),
  Schema.Struct({ name: Schema.String, path: Schema.String }),
  Schema.Struct({ choices: Schema.Array(Schema.String) }),
]).annotate({
  identifier: "HealthStep",
  description:
    "`text` is prose, `command` is runnable as-is, `heading` starts a group, `path` is a host directory for `name`, `choices` are alternatives (one suffices).",
});
export type HealthStep = typeof HealthStep.Type;

export const NodeHealthCheck = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,63}$/u)),
  status: HealthStatus,
  title: Schema.String,
  found: Schema.String,
  effect: Schema.String,
  fix: Schema.NullOr(Schema.Array(HealthStep)),
  ranAt: Schema.DateTimeUtcFromString,
  volumes: Schema.optionalKey(Schema.Array(HealthVolume)),
  organisations: Schema.optionalKey(
    Schema.Array(Schema.Struct({ id: Ids.OrgId, name: Schema.String })),
  ),
  storage: Schema.optionalKey(HealthStorage),
}).annotate({
  identifier: "NodeHealthCheck",
});
export type NodeHealthCheck = typeof NodeHealthCheck.Type;

export const NodeIdentity = Schema.Struct({
  version: Schema.String,
  availableVersion: Schema.NullOr(Schema.String).annotate({
    description:
      "Installable update version, or `null` before check, if up to date, or without `node.settings`.",
  }),
  name: Schema.String,
  addresses: Schema.Array(Schema.String),
}).annotate({
  identifier: "NodeIdentity",
  description: "Node name and public IPs for published ports (IPv4 before IPv6).",
});
export type NodeIdentity = typeof NodeIdentity.Type;

export const NodeIdentitySnapshot = Schema.Struct({
  cursor: Cursor,
  node: NodeIdentity,
}).annotate({ identifier: "NodeIdentitySnapshot" });

export const NodeHealthReport = Schema.Struct({
  checks: Schema.Array(NodeHealthCheck),
}).annotate({ identifier: "NodeHealthReport" });
export type NodeHealthReport = typeof NodeHealthReport.Type;

export const ProjectCreate = Schema.Struct({ name: Name }).annotate({
  identifier: "ProjectCreate",
});

export const ProjectUpdate = Schema.Struct({
  name: Name,
  look: ProjectLook.pipe(Schema.NullOr, Schema.optionalKey).annotate({
    description: "Omit to keep; `null` resets to default.",
  }),
  revision: Revision,
}).annotate({ identifier: "ProjectUpdate" });

export const PortCreate = Schema.Struct({
  containerPort: Port,
  protocol: Protocol,
  http: Schema.optionalKey(Schema.Boolean),
  hostPort: Port.pipe(Schema.NullOr, Schema.optionalKey),
}).annotate({ identifier: "PortCreate" });
export type PortCreate = typeof PortCreate.Type;

const Text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096));

/**
 * Rejects local image references (bare hex IDs, `sha256:` digests, and `alloco.local/` tags)
 * so units cannot bypass `buildId` and pin images built elsewhere on the node.
 */
const NODE_LOCAL_IMAGE = /^(?:sha256:|alloco\.local\/|[0-9a-f]+$)/u;

export const ProcessTmpfs = Schema.Struct({
  path: TmpfsPath,
  sizeMiB: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_536 }))),
  mode: Schema.optionalKey(TmpfsModeOctal),
}).annotate({
  identifier: "ProcessTmpfs",
  description: 'Extra writable tmpfs mount. `sizeMiB` defaults to 64; `mode` defaults to `"1777"`.',
});

/** A registry image as asked for: never an image ID or build this node holds. */
export const ImageName = Text.check(Schema.makeFilter((image: string) => imageClash({ image })));

const imageClash = (process: {
  readonly image?: string | undefined;
  readonly buildId?: Ids.BuildId | null | undefined;
}) => {
  if (process.buildId !== undefined && process.buildId !== null) {
    return process.image === undefined || process.image === builtImage(process.buildId)
      ? undefined
      : "specify either image or buildId, not both";
  }
  return process.image !== undefined && NODE_LOCAL_IMAGE.test(process.image)
    ? "must be a registry image, not a local image ID or an alloco.local/ build"
    : undefined;
};

const imageIssue = (process: Parameters<typeof imageClash>[0]) =>
  process.image === undefined && (process.buildId ?? null) === null
    ? "specify an image or a buildId"
    : imageClash(process);

const imageCheck = (issueOf: (process: Parameters<typeof imageClash>[0]) => string | undefined) =>
  Schema.makeFilter((process: Parameters<typeof imageClash>[0]) => {
    const issue = issueOf(process);
    return issue === undefined ? undefined : { path: ["image"], issue };
  });

export const ProcessInput = Schema.Struct({
  image: Schema.optionalKey(Text),
  buildId: Ids.BuildId.pipe(Schema.NullOr, Schema.optionalKey),
  imageDigest: Schema.optionalKey(Schema.String).annotate({
    description: "Ignored on write. Digests stay pinned while `image` is unchanged.",
  }),
  user: ProcessUser.pipe(Schema.NullOr, Schema.optionalKey),
  runsAs: Schema.optionalKey(ResolvedUser).annotate({ description: "Ignored on write." }),
  entrypoint: Schema.String.pipe(Schema.Array, Schema.NullOr, Schema.optionalKey),
  cmd: Schema.String.pipe(Schema.Array, Schema.NullOr, Schema.optionalKey),
  workingDir: Text.pipe(Schema.NullOr, Schema.optionalKey),
  console: Schema.optionalKey(Schema.Boolean),
  stopGraceSeconds: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 600 })).pipe(
    Schema.NullOr,
    Schema.optionalKey,
  ),
  tmpfs: ProcessTmpfs.pipe(Schema.Array, Schema.check(Schema.isMaxLength(16)), Schema.optionalKey),
  capAdd: UnitCapability.pipe(Schema.Array, Schema.optionalKey).annotate({
    description: "Linux capabilities added over the dropped default set (default none).",
  }),
  shmSizeBytes: Schema.Int.check(
    Schema.isBetween({ minimum: SHM_BOUNDS.min, maximum: SHM_BOUNDS.max }),
  )
    .pipe(Schema.NullOr, Schema.optionalKey)
    .annotate({
      description:
        "`/dev/shm` size in bytes, up to the memory limit. Omit or `null` for 1/4 of memory limit (min 64 MiB).",
    }),
  readiness: UnitReadiness.pipe(Schema.NullOr, Schema.optionalKey).annotate({
    description: 'Startup readiness check (default `{ type: "running" }`). Applies on next start.',
  }),
})
  .check(imageCheck(imageIssue))
  .annotate({
    identifier: "ProcessInput",
    description:
      "App process using registry `image` or succeeded `buildId`. Omitted or `null` fields inherit image defaults (`user` falls back to `10000:10000` if unset or root). Changed `image` tags are resolved and pinned (fails with `image_unresolved` if unavailable).",
  });
export type ProcessInput = typeof ProcessInput.Type;

export const ProcessPatch = Schema.Struct({
  ...ProcessInput.fields,
  console: Schema.Boolean.pipe(Schema.NullOr, Schema.optionalKey),
  tmpfs: ProcessTmpfs.pipe(
    Schema.Array,
    Schema.check(Schema.isMaxLength(16)),
    Schema.NullOr,
    Schema.optionalKey,
  ),
  capAdd: UnitCapability.pipe(Schema.Array, Schema.NullOr, Schema.optionalKey).annotate({
    description: "Replaces added capabilities; `null` or `[]` clears.",
  }),
})
  .check(imageCheck(imageClash))
  .annotate({
    identifier: "ProcessPatch",
    description:
      "Partial process update. Omitted fields stay, arrays replace whole, `null` resets to default. Setting `image` or `buildId` replaces both.",
  });
export type ProcessPatch = typeof ProcessPatch.Type;

export const MountInput = Schema.Struct({
  volumeId: Ids.VolumeId,
  volumeName: Schema.optionalKey(Name).annotate({ description: "Ignored on write." }),
  target: Text,
  readOnly: Schema.optionalKey(Schema.Boolean),
}).annotate({
  identifier: "MountInput",
  description: "Mount an existing project volume at `target`.",
});
export type MountInput = typeof MountInput.Type;

const NewVolumeMountInput = Schema.Struct({
  create: Schema.Struct({
    name: Name,
    capBytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
  }),
  target: Text,
  readOnly: Schema.optionalKey(Schema.Boolean),
}).annotate({
  identifier: "NewVolumeMountInput",
  description:
    "Create and mount a new volume at `target`. `capBytes` counts against the disk budget; ownership matches the container user.",
});

export const CreateMountInput = Schema.Union([MountInput, NewVolumeMountInput]).annotate({
  identifier: "CreateMountInput",
});
export type CreateMountInput = typeof CreateMountInput.Type;

export const VariableInput = Schema.Struct({
  key: VariableKey,
  kind: VariableKind,
  value: VariableValue,
}).annotate({
  identifier: "VariableInput",
  description: "Server variable. Secrets are encrypted and omitted from reads.",
});

const InstallValues = Schema.Record(VariableKey, VariableValue).annotate({
  identifier: "InstallValues",
  description: "Recipe variables by name. Recipe secrets are encrypted.",
});

export const UnitCreate = Schema.Struct({
  name: Name,
  kind: UnitKind,
  process: Schema.optionalKey(ProcessInput),
  recipeRevisionId: Schema.optionalKey(Ids.RecipeRevisionId),
  values: Schema.optionalKey(InstallValues),
  limits: Schema.optionalKey(UnitLimits),
  mounts: CreateMountInput.pipe(
    Schema.Array,
    Schema.check(Schema.isMaxLength(64)),
    Schema.optionalKey,
  ),
  ports: PortCreate.pipe(Schema.Array, Schema.check(Schema.isMaxLength(64)), Schema.optionalKey),
  startsAfter: Ids.UnitId.pipe(Schema.Array, Schema.optionalKey),
  variables: VariableInput.pipe(
    Schema.Array,
    Schema.check(Schema.isMaxLength(256)),
    Schema.optionalKey,
  ),
  start: Schema.optionalKey(Schema.Boolean),
}).annotate({
  identifier: "UnitCreate",
  description: `Creates a server atomically. Provide \`process\` or \`recipeRevisionId\` (with \`values\`). Limits default to recipe limits, or ${DEFAULT_LIMITS.cpuMillis} millicores, ${DEFAULT_LIMITS.memoryMiB} MiB RAM, ${DEFAULT_LIMITS.pidsLimit} PIDs. Early failures roll back; later failures keep the server with error in \`setup\`.`,
});
export type UnitCreate = typeof UnitCreate.Type;

export const UnitUpdate = Schema.Struct({
  name: Schema.optionalKey(Name),
  revision: Revision,
  limits: Schema.optionalKey(UnitLimits),
  process: Schema.optionalKey(ProcessPatch),
  recipeRevisionId: Schema.optionalKey(Ids.RecipeRevisionId),
  values: Schema.optionalKey(
    InstallValues.annotate({
      description:
        "Only with `recipeRevisionId`. Supplies target revision variables atomically; missing `generate` secrets are auto-generated.",
    }),
  ),
  startsAfter: Ids.UnitId.pipe(Schema.Array, Schema.optionalKey),
  mounts: MountInput.pipe(Schema.Array, Schema.check(Schema.isMaxLength(64)), Schema.optionalKey),
  rollback: Schema.optionalKey(Schema.NullOr(UnitRollback)),
}).annotate({
  identifier: "UnitUpdate",
  description:
    "Updates a server using its `revision`. Fields replace existing values except `process` (merges). `mounts` replaces the full list without deleting volume data. Limits apply live when supported; process, recipe and mount edits apply on next restart. `limits` needs `servers.resize`; `recipeRevisionId` needs `power.update`.",
});
export type UnitUpdate = typeof UnitUpdate.Type;

export const UnitChange = Schema.Struct({
  unit: Unit,
  operationId: Schema.NullOr(Ids.OperationId),
}).annotate({
  identifier: "UnitChange",
  description:
    "Server snapshot and `operationId` if async work is running (`null` if done). For staged edits, `unit` is pre-commit until the operation finishes.",
});
export type UnitChange = typeof UnitChange.Type;

export const PortUpdate = Schema.Struct({ hostPort: Schema.NullOr(Port) }).annotate({
  identifier: "PortUpdate",
  description:
    "Set `hostPort` to publish from organisation ranges, or `null` to unpublish. New host ports publish on next start; moving or unpublishing a live port returns `port_live` until stopped.",
});
export type PortUpdate = typeof PortUpdate.Type;

const Slug = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,62}$/u));
const RecipeYaml = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(262_144));

export const RecipeCreate = Schema.Struct({
  slug: Slug,
  name: Name,
  shareGroups: ShareGroup.pipe(Schema.Array, Schema.optionalKey),
  yaml: RecipeYaml,
}).annotate({ identifier: "RecipeCreate" });
export type RecipeCreate = typeof RecipeCreate.Type;

export const RecipeUpdate = Schema.Struct({
  name: Schema.optionalKey(Name),
  shareGroups: ShareGroup.pipe(Schema.Array, Schema.optionalKey),
  yaml: Schema.optionalKey(RecipeYaml),
  revision: Revision,
}).annotate({
  identifier: "RecipeUpdate",
  description: "New YAML appends a revision without altering earlier ones.",
});
export type RecipeUpdate = typeof RecipeUpdate.Type;

export const RecipeCheck = Schema.Struct({ yaml: RecipeYaml }).annotate({
  identifier: "RecipeCheck",
  description: "Recipe YAML to validate without saving.",
});

export const RecipeProblem = Schema.Struct({
  path: Schema.Array(Schema.Union([Schema.String, Schema.Int])),
  message: Schema.String,
}).annotate({
  identifier: "RecipeProblem",
  description: "Validation error at `path` (empty for root).",
});
export type RecipeProblem = typeof RecipeProblem.Type;

export const RecipeChecked = Schema.Struct({ problems: Schema.Array(RecipeProblem) }).annotate({
  identifier: "RecipeChecked",
  description: "Validation errors; empty means valid.",
});
export type RecipeChecked = typeof RecipeChecked.Type;

export const RecipeDraft = Schema.Struct({
  yaml: Schema.String,
  leftOut: Schema.Array(Schema.String).annotate({
    description: "Omitted server settings, one per line.",
  }),
  copied: Schema.Array(Schema.String).annotate({
    description:
      "Verbatim fields that may hold sensitive data (plain variables, commands, readiness). Review `yaml` before sharing.",
  }),
  problems: Schema.Array(RecipeProblem),
}).annotate({
  identifier: "RecipeDraft",
  description:
    "Draft recipe from an existing server. Omits secrets, host ports, domains, volume data and IDs. Anyone allowed to use the recipe can read its YAML.",
});
export type RecipeDraft = typeof RecipeDraft.Type;

export const ProjectList = Schema.Struct({
  cursor: Cursor,
  projects: Schema.Array(Project),
}).annotate({ identifier: "ProjectList" });

export const ProjectSnapshot = Schema.Struct({ cursor: Cursor, project: Project }).annotate({
  identifier: "ProjectSnapshot",
});

export const UnitList = Schema.Struct({ cursor: Cursor, units: Schema.Array(Unit) }).annotate({
  identifier: "UnitList",
});

export const UnitSnapshot = Schema.Struct({ cursor: Cursor, unit: Unit }).annotate({
  identifier: "UnitSnapshot",
});

export const PortList = Schema.Struct({ cursor: Cursor, ports: Schema.Array(UnitPort) }).annotate({
  identifier: "PortList",
});

export const ProjectPortList = Schema.Struct({
  cursor: Cursor,
  projects: Schema.Array(Schema.Struct({ projectId: Ids.ProjectId, ports: PortList.fields.ports })),
}).annotate({ identifier: "ProjectPortList" });

export const BuiltinVariable = Schema.Struct({
  key: Schema.String,
  value: Schema.NullOr(Schema.String).annotate({
    description: "Built-in value on next start, or `null` if unavailable.",
  }),
  unavailable: Schema.optionalKey(
    Schema.String.annotate({
      description: "Reason `value` is `null`.",
    }),
  ),
  overridden: Schema.Boolean.annotate({
    description: "True when a variable overrides this in env and templates.",
  }),
  fixed: Schema.Boolean.annotate({
    description: "True when recipe `runtime.env` overrides this in env (not templates).",
  }),
}).annotate({
  identifier: "BuiltinVariable",
  description: "Built-in `ALLOCO_*` value for env and `{{NAME}}` templates.",
});
export type BuiltinVariable = typeof BuiltinVariable.Type;

export const VariableList = Schema.Struct({
  cursor: Cursor,
  variables: Schema.Array(Variable),
  builtins: Schema.optionalKey(
    Schema.Array(BuiltinVariable).annotate({
      description: "Present for units; omitted for projects.",
    }),
  ),
}).annotate({ identifier: "VariableList" });

export const RecipeList = Schema.Struct({
  cursor: Cursor,
  recipes: Schema.Array(Recipe),
}).annotate({ identifier: "RecipeList" });

export const RecipeSnapshot = Schema.Struct({ cursor: Cursor, recipe: Recipe }).annotate({
  identifier: "RecipeSnapshot",
});

export const RecipeRevisionList = Schema.Struct({
  cursor: Cursor,
  revisions: Schema.Array(RecipeRevisionSummary),
  nextBefore: Schema.NullOr(Ids.RecipeRevisionId),
}).annotate({
  identifier: "RecipeRevisionList",
  description: "Newest first without YAML. Pass `nextBefore` as `before` for older revisions.",
});

export const RecipeRevisionSnapshot = Schema.Struct({
  cursor: Cursor,
  revision: RecipeRevision,
}).annotate({ identifier: "RecipeRevisionSnapshot" });

export const NodeHealthSnapshot = Schema.Struct({
  cursor: Cursor,
  report: NodeHealthReport,
}).annotate({ identifier: "NodeHealthSnapshot" });
