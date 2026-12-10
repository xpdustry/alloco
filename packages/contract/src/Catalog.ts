/**
 * Wire schemas for `catalog/`: projects, units (ports and start order), recipes, variables,
 * and Node Health. Secret values are write-only except through a person's recorded reveal.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import * as SchemaTransformation from "effect/SchemaTransformation";

import { builtImage } from "./Builds.ts";
import { Cursor, OperationState, UnitState } from "./Events.ts";
import * as Ids from "./Ids.ts";
import { UNIT_CAPABILITIES } from "./pure/Capabilities.ts";
import * as CpuSet from "./pure/CpuSet.ts";
import * as VariableValues from "./pure/VariableValues.ts";
import { ContainerGid, ContainerUid } from "./Runtime.ts";
import { Name, Port, Revision } from "./Scalars.ts";

export const Project = Schema.Struct({
  id: Ids.ProjectId,
  organisationId: Ids.OrgId,
  name: Name,
  subnet: Schema.String,
  revision: Revision,
  createdAt: Schema.DateTimeUtcFromString,
}).annotate({
  identifier: "Project",
  description: "Units that share one private `/24` bridge network.",
});
export type Project = typeof Project.Type;

/**
 * Per-unit resource limit bounds. Docker rejects memory below 6 MiB and treats 0 or negative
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
  description: "Every unit runs bounded: no limit is ever unset.",
});
export type UnitLimits = typeof UnitLimits.Type;

export const DEFAULT_LIMITS: UnitLimits = { cpuMillis: 1000, memoryMiB: 1024, pidsLimit: 512 };

export const CoreIndex = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: CpuSet.MAX_CORE_INDEX }),
).annotate({
  identifier: "CoreIndex",
  description: "A logical core of the node, numbered as its kernel numbers them, from 0.",
});
export type CoreIndex = typeof CoreIndex.Type;

export const CpuPins = CoreIndex.pipe(
  Schema.Array,
  Schema.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(CpuSet.MAX_PINS),
    Schema.makeFilter((cores: ReadonlyArray<number>) =>
      cores.every((core, at) => at === 0 || core > (cores[at - 1] ?? -1))
        ? undefined
        : "list each core once, in ascending order",
    ),
  ),
).annotate({
  identifier: "CpuPins",
  description: `The only logical cores a server's processes may run on: 1 to ${CpuSet.MAX_PINS} of them, ascending, each one the node offers (its \`NodeCores\`). Its CPU limit still applies within them, and may not exceed 1000 millicores per pinned core (\`cpu_limit_exceeds_pins\`).`,
});
export type CpuPins = typeof CpuPins.Type;

export const UnitKind = Schema.Literals(["app", "game"]).annotate({ identifier: "UnitKind" });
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

export const UnitCapability = Schema.Literals(UNIT_CAPABILITIES).annotate({
  identifier: "UnitCapability",
});
export type UnitCapability = typeof UnitCapability.Type;

const MiB = 1024 * 1024;

/** `/dev/shm` bounds: at least 1 MiB, at most the largest memory limit a unit may have. */
export const SHM_BOUNDS = { min: MiB, max: LIMIT_BOUNDS.memoryMiB.max * MiB } as const;

/** Bounds of a readiness check's pacing, in seconds. */
export const READINESS_BOUNDS = {
  intervalSeconds: { min: 1, max: 60 },
  probeTimeoutSeconds: { min: 1, max: 30 },
  timeoutSeconds: { min: 5, max: 3600 },
} as const;

/** What a `tcp` or `http` check uses where its pacing is left out. */
export const READINESS_DEFAULTS = { intervalSeconds: 2, probeTimeoutSeconds: 2 } as const;

const ReadinessTimeout = Schema.optionalKey(between(READINESS_BOUNDS.timeoutSeconds));
const readinessPacing = {
  intervalSeconds: Schema.optionalKey(between(READINESS_BOUNDS.intervalSeconds)),
  probeTimeoutSeconds: Schema.optionalKey(between(READINESS_BOUNDS.probeTimeoutSeconds)),
  timeoutSeconds: ReadinessTimeout,
};

const ReadinessPath = Schema.String.check(
  Schema.isPattern(/^\/[\x21-\x7e]*$/u, {
    message: "must start with / and hold no spaces or control characters",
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
          "A final status, 200 to 599. The check reads only the final response, never an interim 1xx, and follows no redirect.",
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
]).annotate({
  identifier: "UnitReadiness",
  description: `When a run counts as ready, which is what servers that start after this one wait for. \`running\`: as soon as its container runs. \`tcp\`: once \`port\` accepts a connection on the server's own address. \`http\`: once a GET of \`path\` on \`port\` answers \`expectedStatus\`, or any 2xx or 3xx without one. \`docker\`: once the image's \`HEALTHCHECK\` reports healthy. \`console\`: once a line of its output holds \`doneLine\`. A check is tried every \`intervalSeconds\` (default ${READINESS_DEFAULTS.intervalSeconds}) and given \`probeTimeoutSeconds\` (default ${READINESS_DEFAULTS.probeTimeoutSeconds}) to answer. \`timeoutSeconds\` after the start got its turn, alloco stops waiting: the servers after it start anyway and an alert says so, while the run is still checked, less often, and is ready if it passes. Left out, the node's start settings decide. Readiness is decided once per run and is not a health check: a run that passed stays ready until it ends and is not checked again, so a check that would fail later neither stops the server nor holds back one that starts after it. Each new run starts unready.`,
});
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
    "What the unit runs, as last saved: `image` as given (a build's own image for `buildId`), `imageDigest` what it was pinned to. `user` is `null` when the image's `USER` applies; `runsAs` is who it runs as. `null` lists keep the image's own. `shmSizeBytes` is `null` when `/dev/shm` takes its default size. `readiness` is what its runs are checked by: `running` unless one was saved, and for a server made from a recipe before recipes named one, its recipe's console line. Sent back as an edit's `process`, it changes nothing.",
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
  "startup_memory_flags",
  "cpu_pins",
]).annotate({
  identifier: "PendingRestartReason",
  description:
    "What a restart would apply. `image`: the image reference, build or digest. `process`: command, user, tmpfs, shared memory, capabilities, other process settings and the server's name; it also stands for any change to a server an earlier alloco started that cannot be told apart. `variables`, `mounts`, published `ports`, managed `files`. `limits_live_failed`: Docker did not take the saved limits on the running server. `startup_memory_flags`: start settings rendered from the memory limit changed; reserved, as no setting is rendered from it today. `cpu_pins`: the cores the server is pinned to.",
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
    "Something the next restart changes that does not call for one. `tmp_size_stale`: limits were applied live, but `paths` (`/tmp`, `/var/tmp` and `/dev/shm`, where the process does not size them) keep their `sizeMiB` until the next restart gives them `nextSizeMiB`.",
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
    "Configuration edited by `PATCH /v1/units/:unitId`. `process` is `null` until a process is saved and its image pinned. `pendingRestart` means the running server differs from its saved configuration, and `pendingRestartReasons` says how; it is empty exactly when `pendingRestart` is false. `restartNotes` are advisories that do not set it. Stopped servers start with the saved configuration.",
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
    "The operation that created the server, until it ends `done`, a later operation on the server does, or the server runs. `failed` or `cancelled` says why in `error` (`null` without Configuration read); retry with the install action (a game) or a start (an app), or delete the server. `at` is when it last changed.",
});
export type UnitSetup = typeof UnitSetup.Type;

export const UnitReadinessProbe = Schema.Struct({
  at: Schema.DateTimeUtcFromString,
  ok: Schema.Boolean,
  detail: Schema.String,
}).annotate({
  identifier: "UnitReadinessProbe",
  description:
    "What the run's readiness check last answered, kept when the answer changes. No check is made once the run is ready, so a passing answer dates from then.",
});
export type UnitReadinessProbe = typeof UnitReadinessProbe.Type;

export const HaltedReason = Schema.Literals(["crash_loop", "pins_unavailable"]).annotate({
  identifier: "HaltedReason",
  description:
    "Why alloco halted a unit: `crash_loop` after repeated crashes, `pins_unavailable` when it is pinned to cores the node no longer offers.",
});
export type HaltedReason = typeof HaltedReason.Type;

export const UnitRuntime = Schema.Struct({
  cause: Schema.NullOr(Schema.String),
  haltedReason: Schema.NullOr(HaltedReason),
  runId: Schema.NullOr(Ids.RunId),
  startedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  observedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  ready: Schema.Boolean,
  readyAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  readinessProbe: Schema.NullOr(UnitReadinessProbe),
}).annotate({
  identifier: "UnitRuntime",
  description:
    "Beside `observedState`, what the supervisor last saw: `cause` explains a halt, a stop or a wait, `haltedReason` names a halt's kind while `observedState` is `halted`, `runId` names the run it belongs to and `startedAt` when that run started, so a running unit has been up since then. `observedAt` is when it entered `observedState`. `ready` says the current run passed its `config.process.readiness` check, once, at `readyAt`: it stays `true` until that run ends, whatever the check would answer later, and a new run starts unready. `readinessProbe` is the last answer the check gave, up to the one that made the run ready: nothing is checked after `readyAt`, so neither says the server is healthy now. It is `null` when the run needs no check or has had none.",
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
  cpuPins: Schema.NullOr(CpuPins).annotate({
    description: "The cores the server is pinned to, or `null` when it may run on any.",
  }),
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
    "A server: one container with a static address on its project's bridge. `config` is `null` for a caller without Configuration read on the unit.",
});
export type Unit = typeof Unit.Type;

export const Protocol = Schema.Literals(["tcp", "udp"]).annotate({ identifier: "Protocol" });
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
    "A container port; `hostPort` publishes it on the node from the organisation's ranges.",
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
  description: "A revision without its YAML; read one revision for that.",
});
export type RecipeRevisionSummary = typeof RecipeRevisionSummary.Type;

export const RecipeRevision = Schema.Struct({
  ...RecipeRevisionSummary.fields,
  yaml: Schema.String,
}).annotate({ identifier: "RecipeRevision", description: "Immutable once written." });
export type RecipeRevision = typeof RecipeRevision.Type;

export const Recipe = Schema.Struct({
  id: Ids.RecipeId,
  slug: Schema.String,
  name: Name,
  shareGroups: Schema.Array(ShareGroup),
  latestRevision: RecipeRevision,
  revision: Revision,
  createdAt: Schema.DateTimeUtcFromString,
}).annotate({ identifier: "Recipe" });
export type Recipe = typeof Recipe.Type;

export const VariableKey = Schema.String.check(
  Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u),
).annotate({ identifier: "VariableKey", description: "An environment variable name." });

export const VariableKind = Schema.Literals(["value", "secret"]).annotate({
  identifier: "VariableKind",
});
export type VariableKind = typeof VariableKind.Type;

/**
 * Escaped wire representation of a variable value: decoding yields the stored/container value,
 * and encoding restores the escaped wire form. `${{` is reserved; `$${{` escapes a literal `${{`.
 */
export const VariableValue = Schema.String.check(Schema.isMaxLength(65_536))
  .pipe(
    Schema.decodeTo(
      Schema.String,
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
  revision: Revision,
  createdAt: Schema.DateTimeUtcFromString,
}).annotate({
  identifier: "Variable",
  description:
    "`value` is always `null` for a secret: only an explicit, recorded reveal by a person reads one back.",
});
export type Variable = typeof Variable.Type;

export const VariableEdit = Schema.Union([
  Schema.Struct({ op: Schema.Literal("keep"), key: VariableKey }),
  Schema.Struct({
    op: Schema.Literal("set"),
    key: VariableKey,
    kind: VariableKind,
    value: VariableValue,
    revision: Schema.NullOr(Revision),
  }),
  Schema.Struct({ op: Schema.Literal("remove"), key: VariableKey, revision: Revision }),
]).annotate({
  identifier: "VariableEdit",
  description:
    "`keep` leaves a variable unchanged, including secret values. `set` writes a value. `remove` deletes a variable. Send the revision you read, or `null` when creating a variable. If it changed, was added or was removed since that read, the entire edit returns `stale_revision` without changes. Values use `VariableValue` escaping.",
});
export type VariableEdit = typeof VariableEdit.Type;

export const RevealedSecret = Schema.Struct({ value: Schema.String }).annotate({
  identifier: "RevealedSecret",
  description: "A secret's plaintext, shown to a person at their request and recorded in History.",
});
export type RevealedSecret = typeof RevealedSecret.Type;

export const VariableEdits = Schema.Struct({
  edits: Schema.Array(VariableEdit).check(Schema.isMaxLength(256)),
}).annotate({ identifier: "VariableEdits", description: "Each key appears at most once." });
export type VariableEdits = typeof VariableEdits.Type;

export const HealthStatus = Schema.Literals(["pass", "degraded", "report", "unknown"]).annotate({
  identifier: "HealthStatus",
  description:
    "`unknown`: the check could not run lately (Docker stopped answering, or its last run is too old); `found` says when it last did and what it found then.",
});
export type HealthStatus = typeof HealthStatus.Type;

export const NodeHealthCheck = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,63}$/u)),
  status: HealthStatus,
  title: Schema.String,
  found: Schema.String,
  effect: Schema.String,
  fix: Schema.NullOr(Schema.String),
  ranAt: Schema.DateTimeUtcFromString,
}).annotate({
  identifier: "NodeHealthCheck",
  description:
    "What one check found, what that means, and how to fix it. `ranAt` is when it last ran: what it found is as of then.",
});
export type NodeHealthCheck = typeof NodeHealthCheck.Type;

export const NodeIdentity = Schema.Struct({
  name: Schema.String,
  addresses: Schema.Array(Schema.String),
}).annotate({
  identifier: "NodeIdentity",
  description:
    "The node every unit runs on: its name, and the public addresses a published `hostPort` is reached at, IPv4 before IPv6 as the node admin listed them. Empty until one is configured.",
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

const imageClash = (process: {
  readonly image?: string | undefined;
  readonly buildId?: Ids.BuildId | null | undefined;
}) => {
  if (process.buildId !== undefined && process.buildId !== null) {
    return process.image === undefined || process.image === builtImage(process.buildId)
      ? undefined
      : "name an image or a buildId, not both";
  }
  return process.image !== undefined && NODE_LOCAL_IMAGE.test(process.image)
    ? "must name a registry image, not a local image id or an alloco.local/ build"
    : undefined;
};

const imageIssue = (process: Parameters<typeof imageClash>[0]) =>
  process.image === undefined && (process.buildId ?? null) === null
    ? "name an image or a buildId"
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
    description: "Ignored: a saved digest is kept for as long as `image` stays the same.",
  }),
  user: ProcessUser.pipe(Schema.NullOr, Schema.optionalKey),
  runsAs: Schema.optionalKey(ResolvedUser).annotate({ description: "Ignored." }),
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
      "Capabilities added back over the dropped default set, for images whose entrypoint chowns its data and drops to its own user (`CHOWN`, `SETUID`, `SETGID`, often `DAC_OVERRIDE` and `FOWNER`) or binds a port below 1024 in host networking. Left out, none.",
  }),
  shmSizeBytes: Schema.Int.check(
    Schema.isBetween({ minimum: SHM_BOUNDS.min, maximum: SHM_BOUNDS.max }),
  )
    .pipe(Schema.NullOr, Schema.optionalKey)
    .annotate({
      description:
        "Size of `/dev/shm` in bytes, at most the server's memory limit: the container's memory is charged for what it holds. Left out or `null`, a quarter of the memory limit, and at least 64 MiB.",
    }),
  readiness: UnitReadiness.pipe(Schema.NullOr, Schema.optionalKey).annotate({
    description:
      "When a run counts as ready. Left out or `null`, as soon as its container runs. It applies from the server's next start.",
  }),
})
  .check(imageCheck(imageIssue))
  .annotate({
    identifier: "ProcessInput",
    description:
      "What an app runs: a registry `image`, or a succeeded build of the same project by `buildId` (`image` may then repeat that build's own image). Without `user`, or with `null`, it runs as the image's `USER`, or as 10000:10000 when the image names none or root. A left-out or `null` field keeps the image's own. A new or changed `image` tag is asked at its registry, and the operation that saves it pins that digest; it fails with `image_unresolved` when the registry does not give one. Restarts run the pinned digest. A read's `config.process` is one: sent back unchanged, nothing is pinned again.",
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
    description: "Replaces the added capabilities; `null` or `[]` adds none.",
  }),
})
  .check(imageCheck(imageClash))
  .annotate({
    identifier: "ProcessPatch",
    description:
      "Changes what an app runs one field at a time: a left-out field keeps its saved value, a given one replaces it (lists whole), and `null` resets it to what a new server gets. Naming `image` or `buildId` replaces both. A server without a process yet needs one of them. The rules of `ProcessInput` apply to the result. A read's `config.process` sent back unchanged pins nothing again.",
  });
export type ProcessPatch = typeof ProcessPatch.Type;

export const MountInput = Schema.Struct({
  volumeId: Ids.VolumeId,
  volumeName: Schema.optionalKey(Name).annotate({ description: "Ignored." }),
  target: Text,
  readOnly: Schema.optionalKey(Schema.Boolean),
}).annotate({
  identifier: "MountInput",
  description: "A volume of the server's own project, mounted at `target`.",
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
    "A new volume of the server's own project, made with it and mounted at `target`. Its name is free in the project, its cap counts against the disk budget, and it belongs to the user the server runs as.",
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
  description: `Creates a server and its resources atomically. Invalid names, ports, budgets, mounts or start order leave no resources behind. Image pinning or volume ownership failures also undo creation. Later failures leave a server with failed setup; see \`setup\` for details. Run an install to retry, or delete the server. Deletion also removes newly created volumes and their files unless another server mounts them or a backup references them. Repeating a completed create returns \`name_taken\`. Apps use \`process\`; games use \`recipeRevisionId\`, installed onto their mounts with \`values\`. The returned operation pins the image, prepares volumes, installs the recipe and starts the server when \`start\` is true. Limits default to the recipe's limits, or ${DEFAULT_LIMITS.cpuMillis} CPU millis, ${DEFAULT_LIMITS.memoryMiB} MiB and ${DEFAULT_LIMITS.pidsLimit} processes.`,
});
export type UnitCreate = typeof UnitCreate.Type;

export const UnitUpdate = Schema.Struct({
  name: Schema.optionalKey(Name),
  revision: Revision,
  limits: Schema.optionalKey(UnitLimits),
  cpuPins: Schema.optionalKey(Schema.NullOr(CpuPins)).annotate({
    description:
      "Pins the server to these cores, or with `null` lets it run on any. Changing them takes what its limits take and applies on the next restart. Refused as `cpu_pin_out_of_range` for a core the node does not offer.",
  }),
  process: Schema.optionalKey(ProcessPatch),
  recipeRevisionId: Schema.optionalKey(Ids.RecipeRevisionId),
  startsAfter: Ids.UnitId.pipe(Schema.Array, Schema.optionalKey),
  mounts: MountInput.pipe(Schema.Array, Schema.check(Schema.isMaxLength(64)), Schema.optionalKey),
}).annotate({
  identifier: "UnitUpdate",
  description:
    "Replaces each supplied field, except `process`, which merges field by field (`ProcessPatch`). `mounts` replaces the full mount list; omitted volumes are detached without deleting their data. Returns `stale_revision` without changes if the server changed since `revision`. Values from `config.process` and `config.mounts` can be sent back unchanged. A game's process must match its recipe. An unchanged save writes nothing and starts no operation. Limits apply to running servers immediately (if Docker refuses live limits, the new limits stay saved and `config.pendingRestart` is true). Process, recipe and mount changes apply on the next restart (`config.pendingRestart`); saving does not restart the server. When an edit needs image pinning or volume preparation, the catalog changes commit atomically once preparation finishes; follow `operationId` to see when the edit lands. While an operation runs, an identical request returns that operation; other requests return `busy` with its ID. Use start and stop actions for power, and `DELETE` for deletion.",
});
export type UnitUpdate = typeof UnitUpdate.Type;

export const UnitChange = Schema.Struct({
  unit: Unit,
  operationId: Schema.NullOr(Ids.OperationId),
}).annotate({
  identifier: "UnitChange",
  description:
    "The server snapshot (`unit`) and the background operation (`operationId`) doing work outside the catalog (pinning the image, preparing volumes, installing, applying limits, starting), or `null` when nothing runs asynchronously. For staged edits that require image pinning or volume preparation, `unit` reflects the server before the operation's commit step; follow `/v1/operations/:operationId` until it finishes.",
});
export type UnitChange = typeof UnitChange.Type;

export const PortUpdate = Schema.Struct({ hostPort: Schema.NullOr(Port) }).annotate({
  identifier: "PortUpdate",
  description:
    "Publishes the port on `hostPort` from the organisation's ranges, moves it there, or with `null` keeps it inside the project. The port keeps its id, so its domains stay linked. A running server publishes a new port on its next start; moving or unpublishing a published one is refused (`port_live`) until it stops.",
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
  description: "New YAML appends a revision; earlier revisions stay as they were.",
});
export type RecipeUpdate = typeof RecipeUpdate.Type;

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

export const VariableList = Schema.Struct({
  cursor: Cursor,
  variables: Schema.Array(Variable),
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
  description:
    "Newest first, without YAML. `nextBefore`, passed as `before`, reads on; `null` when nothing older is left.",
});

export const RecipeRevisionSnapshot = Schema.Struct({
  cursor: Cursor,
  revision: RecipeRevision,
}).annotate({ identifier: "RecipeRevisionSnapshot" });

export const CorePinner = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("unit"),
    unitId: Ids.UnitId,
    name: Name,
    projectId: Ids.ProjectId,
    projectName: Name,
    running: Schema.Boolean,
    cpuMillis: Schema.Int,
  }),
  Schema.Struct({ kind: Schema.Literal("hidden"), running: Schema.Boolean }),
]).annotate({
  identifier: "CorePinner",
  description:
    "A server pinned to a core: one the caller can see, or `hidden`, a server of an organisation the caller does not see, named by nothing but whether it runs.",
});
export type CorePinner = typeof CorePinner.Type;

export const CoreUse = Schema.Struct({
  core: CoreIndex,
  pinned: Schema.Array(CorePinner),
  oversubscribed: Schema.Boolean.annotate({
    description:
      "More than one running server is pinned to this core, so they compete for it whatever their CPU limits say.",
  }),
}).annotate({ identifier: "CoreUse" });
export type CoreUse = typeof CoreUse.Type;

export const NodeCores = Schema.Struct({
  count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
    description:
      "How many logical cores the node offers to pin to: those online, within the cpuset alloco runs under.",
  }),
  siblings: CoreIndex.pipe(Schema.Array, Schema.Array, Schema.optionalKey).annotate({
    description:
      "Cores that share a physical core (SMT threads), one group per physical core, when the node can tell.",
  }),
  cores: Schema.Array(CoreUse).annotate({
    description:
      "Every core the node offers, ascending by the ID its kernel gives it (IDs may skip, as in `0-1,3`), with what is pinned to it.",
  }),
}).annotate({
  identifier: "NodeCores",
  description:
    "The node's logical cores and the servers pinned to each. For any member of the node: servers the caller cannot see show as `hidden`.",
});
export type NodeCores = typeof NodeCores.Type;

export const NodeHealthSnapshot = Schema.Struct({
  cursor: Cursor,
  report: NodeHealthReport,
}).annotate({ identifier: "NodeHealthSnapshot" });
