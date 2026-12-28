import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as Struct from "effect/Struct";

import { builtImage } from "./Builds.ts";
import {
  Cursor,
  cursorList,
  cursorPage,
  cursorSnapshot,
  OperationState,
  UnitState,
} from "./Events.ts";
import * as Ids from "./Ids.ts";
import { IdSuffix } from "./Ids.ts";
import { ContainerGid, ContainerUid } from "./Runtime.ts";
import { Name, Port, Revision, VariableValues, listingChoices } from "./Scalars.ts";

/** Linux capabilities a process may add back over alloco's `CapDrop: ALL`. */
export const Capabilities = {
  UNIT_CAPABILITIES: ["NET_BIND_SERVICE", "CHOWN", "SETUID", "SETGID", "DAC_OVERRIDE", "FOWNER"],
} as const;

const { UNIT_CAPABILITIES } = Capabilities;

export const LookName = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9 -]{0,31}$/u, {
    message:
      "must use lowercase letters, digits, spaces, or dashes, start with a letter, and be at most 32 characters",
  }),
).annotate({ identifier: "LookName" });

export const ProjectLook = Schema.Struct({ icon: LookName, color: LookName }).annotate({
  identifier: "ProjectLook",
  description: "Panel icon and color names assigned to a project.",
});
export type ProjectLook = typeof ProjectLook.Type;

export const Project = Schema.Struct({
  id: Ids.ProjectId,
  organisationId: Ids.OrgId,
  name: Name,
  look: Schema.NullOr(ProjectLook)
    .annotate({
      description: "Custom panel icon and color, or `null` to use the panel's default suggestion.",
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
  description: "Resource limits enforced on every running unit.",
});
export type UnitLimits = typeof UnitLimits.Type;

export const DEFAULT_LIMITS: UnitLimits = { cpuMillis: 1000, memoryMiB: 1024, pidsLimit: 512 };

export const UnitKind = Schema.Literals(["app", "game"])
  .annotate({
    identifier: "UnitKind",
    description:
      "Workload kind. The volumes of an `app` unit start with the files its image declares there. The volumes of a `game` unit start empty.",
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

export const UnitTmpfs = Schema.Struct({
  path: TmpfsPath,
  sizeMiB: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_536 })),
  mode: TmpfsModeOctal,
}).annotate({
  identifier: "UnitTmpfs",
  description: "An extra in-memory writable directory mounted on the container.",
});
export type UnitTmpfs = typeof UnitTmpfs.Type;

export { UNIT_CAPABILITIES };

export const UnitCapability = Schema.Literals(UNIT_CAPABILITIES)
  .annotate({
    identifier: "UnitCapability",
  })
  .pipe(listingChoices);
export type UnitCapability = typeof UnitCapability.Type;

const MiB = 1024 * 1024;

export const SHM_BOUNDS = { min: MiB, max: LIMIT_BOUNDS.memoryMiB.max * MiB } as const;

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
          "Expected final HTTP status (200 to 599). Interim 1xx responses are ignored and redirects are not followed.",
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
    description: `Readiness check evaluated on startup for dependency ordering (\`startsAfter\`). \`running\` passes as soon as the container runs. \`tcp\` connects to \`port\`. \`http\` sends GET \`path\` on \`port\` and checks \`expectedStatus\` (any 2xx or 3xx if omitted). \`docker\` waits for a healthy container \`HEALTHCHECK\`. \`console\` waits for an output line containing \`doneLine\`. TCP and HTTP probes run every \`intervalSeconds\` (default ${READINESS_DEFAULTS.intervalSeconds}) with a \`probeTimeoutSeconds\` deadline (default ${READINESS_DEFAULTS.probeTimeoutSeconds}). If \`timeoutSeconds\` (default from node start settings) elapses, alloco raises an alert, dependent servers start anyway and a deploy that waits for it fails. Once a run becomes ready, it stays ready until it exits.`,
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
    "Saved container process configuration. `imageDigest` is the pinned digest for `image` (or the built image for `buildId`). `user` is `null` when using the image default; `runsAs` is the effective UID/GID. `null` for `entrypoint`, `cmd`, or `workingDir` uses the image defaults. `shmSizeBytes` is `null` when `/dev/shm` uses the default size. Sending this object back unchanged in an edit is a no-op.",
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
    "Reasons the running container differs from saved configuration. `image`: image reference, build, or digest changed. `process`: command, user, tmpfs, shared memory, capabilities, or server name. `variables`, `mounts`, `ports`, `files`: corresponding configuration changed. `limits_live_failed`: the container runtime rejected a live resource limit update.",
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
    "Advisory notice about changes deferred to the next restart without setting `pendingRestart`. `tmp_size_stale`: live resource limits were applied, but `paths` (`/tmp`, `/var/tmp`, and default `/dev/shm`) keep `sizeMiB` until the next restart resizes them to `nextSizeMiB`.",
});
export type RestartNote = typeof RestartNote.Type;

export const UnitConfig = Schema.Struct({
  process: Schema.NullOr(UnitProcess),
  pinnedRecipeRevisionId: Schema.NullOr(Ids.RecipeRevisionId),
  mounts: Schema.Array(UnitMount),
  pendingRestart: Schema.Boolean,
  pendingRestartReasons: Schema.Array(PendingRestartReason),
  restartNotes: Schema.Array(RestartNote),
}).annotate({
  identifier: "UnitConfig",
  description:
    "Saved configuration managed via `PATCH /v1/units/:unitId`. `process` is `null` until a process is saved and its image is pinned. `pendingRestart` is true when the running container differs from saved configuration, with details in `pendingRestartReasons`. `restartNotes` are informational only. Stopped servers start with the saved configuration.",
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
    "Initial setup operation status, cleared once setup succeeds, a later operation succeeds, or the server runs. On `failed` or `cancelled`, `error` explains the failure (`null` without `settings.read`); retry with the install action (for recipes) or start, or delete the server.",
});
export type UnitSetup = typeof UnitSetup.Type;

export const UnitReadinessProbe = Schema.Struct({
  at: Schema.DateTimeUtcFromString,
  ok: Schema.Boolean,
  detail: Schema.String,
}).annotate({
  identifier: "UnitReadinessProbe",
  description:
    "Most recent readiness probe result, recorded when the outcome changes. Probing stops once the run becomes ready.",
});
export type UnitReadinessProbe = typeof UnitReadinessProbe.Type;

/** The `cause` of a server that waits for a restore, and starts again once its volume is whole. */
export const STOPPED_FOR_RESTORE = "Stopped for a restore.";

export const UnitRuntime = Schema.Struct({
  console: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "Whether the running container was started with standard input open. Independent of pending edits and permission to send commands. Omitted when unknown.",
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
    "Latest runtime state observed by the supervisor. `cause` explains a halt, stop, or wait. `runId` and `startedAt` identify the current or last container run, and `observedAt` is when `observedState` changed. `ready` becomes `true` at `readyAt` once the run passes `config.process.readiness` and stays `true` until the run ends. `readyLate` is `true` while the run has passed its readiness timeout without being ready: it keeps running and may still become ready. `deployId` is the deploy that put the server on its image, or `null` if the image was set another way. `readinessProbe` holds the last probe result before `readyAt`, or `null` if no check is required or none has run yet.",
});
export type UnitRuntime = typeof UnitRuntime.Type;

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
    "Server backed by one container with a static IP on its project bridge. `config` is `null` if the caller lacks `settings.read` on the unit.",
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
      units: Schema.Array(FleetUnit),
    }),
  ),
}).annotate({
  identifier: "Fleet",
  description:
    "Visible projects and their readable servers in one snapshot. Actions indicate whether the caller can create a project, create a server in it or customize the project.",
});
export type Fleet = typeof Fleet.Type;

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
  description:
    "Declared container port. Setting `hostPort` publishes it on the node using a port from the organisation's ranges.",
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
  description:
    "Recipe revision metadata without YAML content. Fetch a single revision to read its YAML.",
});
export type RecipeRevisionSummary = typeof RecipeRevisionSummary.Type;

export const RecipeRevision = Schema.Struct({
  ...RecipeRevisionSummary.fields,
  yaml: Schema.String,
}).annotate({
  identifier: "RecipeRevision",
  description: "Immutable recipe revision with YAML content.",
});
export type RecipeRevision = typeof RecipeRevision.Type;

export const Recipe = Schema.Struct({
  id: Ids.RecipeId,
  slug: Schema.String,
  name: Name,
  shareGroups: Schema.Array(ShareGroup),
  builtIn: Schema.Boolean.annotate({
    description:
      "Built-in recipes keep this flag after edits. alloco applies updates while the latest YAML matches the shipped version. Renaming a recipe preserves updates, and restoring the original YAML re-enables them.",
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
).annotate({ identifier: "VariableKey", description: "An environment variable name." });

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
      "`${{` is reserved. Use `$${{` to enter it as text: `$${{a.B}}` becomes `${{a.B}}`. With two or more dollars before `{{`, one dollar is removed. Responses use the escaped form, so a value can be read and sent back unchanged.",
  });

export const Variable = Schema.Struct({
  id: Ids.VariableId,
  key: VariableKey,
  kind: VariableKind,
  value: Schema.NullOr(VariableValue),
  unmasked: Schema.optionalKey(Schema.Literals(["short", "long"])).annotate({
    description:
      "Set on a secret that logs and console output can show. `short`: the value is too short, or repeats too few characters, to be masked. `long`: the server has too many or too long secrets to mask this one in every form, such as base64.",
  }),
  revision: Revision,
  createdAt: Schema.DateTimeUtcFromString,
}).annotate({
  identifier: "Variable",
  description:
    "Environment variable record. `value` is always `null` for secrets; reading a secret requires an explicit audited reveal by a signed-in person.",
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
        description: `Number of letters and digits. By default what the server's recipe generates for this variable, or ${GENERATED_LENGTH_DEFAULT}.`,
      }),
    ),
    revision: Schema.NullOr(Revision),
  }),
  Schema.Struct({ op: Schema.Literal("remove"), key: VariableKey, revision: Revision }),
])
  .annotate({
    identifier: "VariableEdit",
    description:
      "`keep` leaves a variable unchanged, including secret values. `set` writes a value. `generate` makes the node store a random secret that it does not return. With `revision: null` it only creates the variable. With the revision of an existing variable it replaces the old value for good. `remove` deletes a variable. Send the revision you read, or `null` when creating a variable. If it changed, was added or was removed since that read, the entire edit returns `stale_revision` without changes. Values use `VariableValue` escaping.",
  })
  .pipe(listingChoices);
export type VariableEdit = typeof VariableEdit.Type;

export const RevealedSecret = Schema.Struct({ value: Schema.String }).annotate({
  identifier: "RevealedSecret",
  description: "A secret's plaintext, shown to a person at their request and recorded in Activity.",
});
export type RevealedSecret = typeof RevealedSecret.Type;

export const MAX_VARIABLE_EDITS = 256;

export const VariableEdits = Schema.Struct({
  edits: Schema.Array(VariableEdit).check(Schema.isMaxLength(MAX_VARIABLE_EDITS)),
}).annotate({ identifier: "VariableEdits", description: "Each key can appear at most once." });
export type VariableEdits = typeof VariableEdits.Type;

export const HealthStatus = Schema.Literals(["pass", "degraded", "report", "unknown"]).annotate({
  identifier: "HealthStatus",
  description:
    "Health check status. `unknown` means the check could not run recently (for example, the container runtime stopped responding or the last check is stale); `found` describes the last known result.",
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
        "What to do about this volume. `choose_backup_policy`: attach a policy that schedules backups, or record why it needs none. `check_backups`: find out why its backups fail, or restore one.",
    }),
  ),
  note: Schema.optionalKey(
    Schema.String.annotate({ description: "What the check found on this volume." }),
  ),
}).annotate({
  identifier: "HealthVolume",
  description: "A volume a health check is about, and the servers that mount it.",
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
    "What uses the filesystem that holds the volumes. `neededBytes` is how much more must be free for the check to pass. `imageBytes` counts images as downloaded, so their unpacked files are in `otherBytes`. A size is `null` when it is not known, and 0 when its files are on another disk.",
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
    "`text` is a sentence to read, and may quote names from servers and files. `command` is written by Alloco, to run as it is. `heading` starts a group: the steps up to the next heading belong to it. `path` is the directory on the host of what `name` names. `choices` are separate ways out, of which one is enough.",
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
  description:
    "Single node health check result, its operational impact, and the steps that fix it if applicable. `volumes`, `organisations` and `storage` name what the check is about. `ranAt` is when the check last ran.",
});
export type NodeHealthCheck = typeof NodeHealthCheck.Type;

export const NodeIdentity = Schema.Struct({
  version: Schema.String,
  availableVersion: Schema.NullOr(Schema.String).annotate({
    description:
      "Installable version from the last update check. Null before a check, when no update is offered, or without node.settings.",
  }),
  name: Schema.String,
  addresses: Schema.Array(Schema.String),
}).annotate({
  identifier: "NodeIdentity",
  description:
    "Node display name and configured public IP addresses where published `hostPort` values are reachable (IPv4 before IPv6). Empty until configured.",
});
export type NodeIdentity = typeof NodeIdentity.Type;

export const NodeIdentitySnapshot = cursorSnapshot("NodeIdentitySnapshot", "node", NodeIdentity);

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
    description: "Omit to keep the current look. Pass `null` to reset to the default suggestion.",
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
  description:
    'An extra writable tmpfs mount (for example `/run/mysqld` or `/var/cache/nginx`). `sizeMiB` defaults to 64; `mode` defaults to `"1777"`.',
});
export type ProcessTmpfs = typeof ProcessTmpfs.Type;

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
    description: "Ignored on write. Saved digests remain pinned while `image` is unchanged.",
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
    description:
      "Linux capabilities added back over the dropped default set, such as `CHOWN`, `SETUID`, `SETGID`, `DAC_OVERRIDE`, or `FOWNER` for entrypoints that adjust permissions and drop privileges. Defaults to none.",
  }),
  shmSizeBytes: Schema.Int.check(
    Schema.isBetween({ minimum: SHM_BOUNDS.min, maximum: SHM_BOUNDS.max }),
  )
    .pipe(Schema.NullOr, Schema.optionalKey)
    .annotate({
      description:
        "Size of `/dev/shm` in bytes, up to the server's memory limit (usage counts against container memory). When omitted or `null`, defaults to one quarter of the memory limit with a 64 MiB minimum.",
    }),
  readiness: UnitReadiness.pipe(Schema.NullOr, Schema.optionalKey).annotate({
    description:
      'Startup readiness check. Defaults to `{ type: "running" }` when omitted or `null`. Takes effect on the next start.',
  }),
})
  .check(imageCheck(imageIssue))
  .annotate({
    identifier: "ProcessInput",
    description:
      "Process configuration for an app server using a registry `image` or a succeeded project build `buildId`. When `user` is omitted or `null`, the container runs as the image's `USER` (or `10000:10000` if unset or root). Omitted or `null` fields inherit image defaults. New or changed `image` tags are resolved to a digest from the registry and pinned (failing with `image_unresolved` if unavailable). Sending an unchanged `config.process` object back does not re-resolve the digest.",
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
    description: "Replaces added capabilities; pass `null` or `[]` to clear.",
  }),
})
  .check(imageCheck(imageClash))
  .annotate({
    identifier: "ProcessPatch",
    description:
      "Partial update for an app server's process configuration. Omitted fields keep their saved values, supplied values replace them (replacing arrays in full), and `null` resets to defaults. Setting `image` or `buildId` replaces both. A server without a saved process must provide one of them. Sending an unchanged `config.process` does not re-pin the image.",
  });
export type ProcessPatch = typeof ProcessPatch.Type;

export const MountInput = Schema.Struct({
  volumeId: Ids.VolumeId,
  volumeName: Schema.optionalKey(Name).annotate({ description: "Ignored on write." }),
  target: Text,
  readOnly: Schema.optionalKey(Schema.Boolean),
}).annotate({
  identifier: "MountInput",
  description: "Existing volume in the server's project mounted at `target`.",
});
export type MountInput = typeof MountInput.Type;

export const NewVolumeMountInput = Schema.Struct({
  create: Schema.Struct({
    name: Name,
    capBytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
  }),
  target: Text,
  readOnly: Schema.optionalKey(Schema.Boolean),
}).annotate({
  identifier: "NewVolumeMountInput",
  description:
    "Creates a new volume in the server's project and mounts it at `target`. The name must be unique in the project, `capBytes` counts against the disk budget, and ownership matches the server's container user.",
});
export type NewVolumeMountInput = typeof NewVolumeMountInput.Type;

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
  description:
    "A server variable. Secret values are encrypted on receipt and omitted from normal reads. Values use `VariableValue` escaping.",
});
export type VariableInput = typeof VariableInput.Type;

export const InstallValues = Schema.Record(VariableKey, VariableValue).annotate({
  identifier: "InstallValues",
  description:
    "Recipe variables by name. Variables marked secret by the recipe are encrypted. Values use `VariableValue` escaping.",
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
  description: `Creates a server and its resources atomically. Validation, budget, image pinning, and volume ownership failures roll back all created resources. Later failures keep the server with error details in \`setup\`; retry setup with the install action or delete the server (which also removes newly created volumes unless another server or backup references them). Repeating a completed create returns \`name_taken\`. Provide either \`process\` or \`recipeRevisionId\` (which sets \`kind\` from the recipe and installs onto mounts with \`values\`). Limits default to the recipe's limits, or ${DEFAULT_LIMITS.cpuMillis} CPU millis, ${DEFAULT_LIMITS.memoryMiB} MiB RAM, and ${DEFAULT_LIMITS.pidsLimit} PIDs.`,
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
        "Valid only with `recipeRevisionId`. Supply values for variables declared by the target revision. Switching revisions and updating variables commits atomically, returning `stale_revision` if any affected variable changed concurrently. Secrets are encrypted and missing `generate` secrets are auto-generated.",
    }),
  ),
  startsAfter: Ids.UnitId.pipe(Schema.Array, Schema.optionalKey),
  mounts: MountInput.pipe(Schema.Array, Schema.check(Schema.isMaxLength(64)), Schema.optionalKey),
}).annotate({
  identifier: "UnitUpdate",
  description:
    "Updates a server. Supplied fields replace existing values, except `process` which merges field by field (`ProcessPatch`); a recipe server's process must still match its recipe. `mounts` replaces the full mount list and detaches omitted volumes without deleting data. Returns `stale_revision` if the server changed since `revision`. Editing `limits` requires `servers.resize`; changing `recipeRevisionId` requires `power.update`. No-op saves write nothing and start no operation. An identical request while a staged edit operation is running returns that operation; other concurrent requests return `busy`. Limits apply live when supported (otherwise `config.pendingRestart` is set). Process, recipe, and mount edits take effect on the next restart. Edits requiring image pinning or volume preparation commit when the returned operation finishes.",
});
export type UnitUpdate = typeof UnitUpdate.Type;

export const UnitChange = Schema.Struct({
  unit: Unit,
  operationId: Schema.NullOr(Ids.OperationId),
}).annotate({
  identifier: "UnitChange",
  description:
    "Server snapshot (`unit`) and background operation ID (`operationId`) when asynchronous work is running (image pinning, volume preparation, install, live limit update, or startup), or `null` if complete. For staged edits, `unit` reflects pre-commit state until `/v1/operations/:operationId` finishes.",
});
export type UnitChange = typeof UnitChange.Type;

export const PortUpdate = Schema.Struct({ hostPort: Schema.NullOr(Port) }).annotate({
  identifier: "PortUpdate",
  description:
    "Publishes or moves the port to `hostPort` within the organisation's ranges, or unpublishes it with `null`. The port ID and attached domains stay linked. Running servers publish newly added host ports on the next start; moving or unpublishing an already published port returns `port_live` until the server stops.",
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
  description: "Supplying new YAML appends a new revision while preserving earlier revisions.",
});
export type RecipeUpdate = typeof RecipeUpdate.Type;

export const RecipeCheck = Schema.Struct({ yaml: RecipeYaml }).annotate({
  identifier: "RecipeCheck",
  description: "Recipe YAML to validate without saving.",
});
export type RecipeCheck = typeof RecipeCheck.Type;

export const RecipeProblem = Schema.Struct({
  path: Schema.Array(Schema.Union([Schema.String, Schema.Int])),
  message: Schema.String,
}).annotate({
  identifier: "RecipeProblem",
  description:
    "A validation error. Follow the keys and array indexes in `path` from the document root. An empty path refers to the whole document.",
});
export type RecipeProblem = typeof RecipeProblem.Type;

export const RecipeChecked = Schema.Struct({ problems: Schema.Array(RecipeProblem) }).annotate({
  identifier: "RecipeChecked",
  description:
    "Validation errors that prevent saving the recipe. An empty list means the YAML passed validation.",
});
export type RecipeChecked = typeof RecipeChecked.Type;

export const RecipeDraft = Schema.Struct({
  yaml: Schema.String,
  leftOut: Schema.Array(Schema.String).annotate({
    description: "Server settings omitted from the draft, one item per line.",
  }),
  copied: Schema.Array(Schema.String).annotate({
    description:
      "Fields copied verbatim that may contain sensitive data, including plain variables, fixed values, commands, entrypoints, and readiness checks. Lists field names only; review their values in `yaml` before sharing.",
  }),
  problems: Schema.Array(RecipeProblem).annotate({
    description: "Validation errors in the draft, matching `POST /v1/recipe-checks`.",
  }),
}).annotate({
  identifier: "RecipeDraft",
  description:
    "Recipe draft generated from an existing server. Omits encrypted secrets, host ports, domains, volume data, and IDs. Review `copied` before saving because anyone allowed to use the recipe can read its YAML.",
});
export type RecipeDraft = typeof RecipeDraft.Type;

export const ProjectList = cursorList("ProjectList", "projects", Project);

export const ProjectSnapshot = cursorSnapshot("ProjectSnapshot", "project", Project);

export const UnitList = cursorList("UnitList", "units", Unit);

export const UnitSnapshot = cursorSnapshot("UnitSnapshot", "unit", Unit);

export const PortList = cursorList("PortList", "ports", UnitPort);

export const BuiltinVariable = Schema.Struct({
  key: Schema.String,
  value: Schema.NullOr(Schema.String).annotate({
    description:
      "Built-in value supplied on the next start, or `null` when unavailable. Unaffected by user-defined variables with the same key.",
  }),
  unavailable: Schema.optionalKey(
    Schema.String.annotate({
      description: "Reason `value` is `null`. Present only when `value` is `null`.",
    }),
  ),
  overridden: Schema.Boolean.annotate({
    description:
      "True when a project or server variable with the same key overrides this value in the environment and file templates.",
  }),
  fixed: Schema.Boolean.annotate({
    description:
      "True when the recipe's `runtime.env` sets the same key. Fixed values override both built-ins and variables in the environment, but not in file templates.",
  }),
}).annotate({
  identifier: "BuiltinVariable",
  description:
    "Built-in `ALLOCO_*` value injected into the container environment and `{{NAME}}` file templates. Includes `ALLOCO_PORT_<NAME>` for every recipe-declared port.",
});
export type BuiltinVariable = typeof BuiltinVariable.Type;

export const VariableList = Schema.Struct({
  cursor: Cursor,
  variables: Schema.Array(Variable),
  builtins: Schema.optionalKey(
    Schema.Array(BuiltinVariable).annotate({
      description:
        "Built-in variables. Present for unit variable listings, omitted for project listings.",
    }),
  ),
}).annotate({ identifier: "VariableList" });

export const RecipeList = cursorList("RecipeList", "recipes", Recipe);

export const RecipeSnapshot = cursorSnapshot("RecipeSnapshot", "recipe", Recipe);

export const RecipeRevisionList = cursorPage(
  "RecipeRevisionList",
  "revisions",
  RecipeRevisionSummary,
  Ids.RecipeRevisionId,
  "Recipe revisions ordered newest first without YAML. Pass `nextBefore` as `before` to fetch older revisions; `null` means there are no more.",
);

export const RecipeRevisionSnapshot = cursorSnapshot(
  "RecipeRevisionSnapshot",
  "revision",
  RecipeRevision,
);

export const NodeHealthSnapshot = cursorSnapshot("NodeHealthSnapshot", "report", NodeHealthReport);

const LinkKind = Schema.Literals(["org", "project", "unit"])
  .annotate({
    identifier: "LinkKind",
  })
  .pipe(listingChoices);

const LinkCode = Schema.String.check(
  Schema.isPattern(new RegExp(`^${IdSuffix.LINK_PATTERN}$`, "u")),
).annotate({ identifier: "LinkCode" });

const LinkTarget = Schema.Struct({
  id: Schema.Union([Ids.OrgId, Ids.ProjectId, Ids.UnitId]),
  organisationId: Ids.OrgId,
}).annotate({
  identifier: "LinkTarget",
  description:
    "The resource and owning organisation for a panel link. The code is a long ID's last ten characters, or a short ID's whole suffix. Missing, ambiguous and inaccessible links all return 404.",
});

const ChildId = Schema.Union([
  Ids.PortId,
  Ids.DomainClaimId,
  Ids.ManagedFileId,
  Ids.RunId,
  Ids.IntegrationId,
  Ids.BackupPolicyId,
  Ids.RoleId,
  Ids.PortRangeId,
]).annotate({ identifier: "ChildId" });

const ResourceParent = Schema.Struct({
  id: ChildId,
  parentId: Schema.Union([Ids.UnitId, Ids.OrgId]),
}).annotate({
  identifier: "ResourceParent",
  description:
    "Parent resource for a child ID: the owning unit for a port, domain, managed file, or run, and the owning organisation for an integration, backup policy, role, or port range. Returns 404 if missing or inaccessible.",
});

export namespace Resources {
  export type LinkKind = typeof LinkKind.Type;
  export type LinkTarget = typeof LinkTarget.Type;
  export type ChildId = typeof ChildId.Type;
  export type ResourceParent = typeof ResourceParent.Type;
}

export const Resources = { LinkKind, LinkCode, LinkTarget, ChildId, ResourceParent };
