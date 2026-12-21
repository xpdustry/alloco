/**
 * Wire schemas for the node's own routes: accounts, `alloco.db` backups, node and gateway status,
 * and server logs. Accounts take Access on the `node` scope, the rest the Node category there.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { Password, PersonSummary, Username } from "./Access.ts";
import { Cursor } from "./Events.ts";
import { GatewayStatus } from "./Gateway.ts";
import * as Ids from "./Ids.ts";
import { GiB } from "./pure/Bytes.ts";
import { DEFAULT_NODE_SETTINGS, NODE_SETTINGS_BOUNDS } from "./pure/NodeSettings.ts";
import { Revision, listingChoices } from "./Scalars.ts";

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const Person = Schema.Struct({
  ...PersonSummary.fields,
  nodeMembership: Schema.NullOr(
    Schema.Struct({ id: Ids.MembershipId, roleId: Ids.RoleId }),
  ).annotate({
    description:
      "The role the person holds on the `node` scope, such as Node Admin; `null` for none. Granted, changed and removed as any membership is.",
  }),
  disabled: Schema.Boolean,
  createdAt: Schema.DateTimeUtcFromString,
  activeSessionCount: Count,
}).annotate({
  identifier: "Person",
  description:
    "A local account. A disabled person keeps their name and memberships but cannot sign in, and every session and token they had is gone.",
});
export type Person = typeof Person.Type;

export const PersonList = Schema.Struct({
  cursor: Cursor,
  people: Schema.Array(Person),
}).annotate({ identifier: "PersonList", description: "Everyone with an account, oldest first." });

export const PersonCreate = Schema.Struct({
  username: Username,
  password: Password,
}).annotate({
  identifier: "PersonCreate",
  description:
    "A new account with an initial password to hand over. It holds nothing until it is granted a membership.",
});
export type PersonCreate = typeof PersonCreate.Type;

export const PersonUpdate = Schema.Struct({
  disabled: Schema.Boolean,
}).annotate({
  identifier: "PersonUpdate",
  description:
    "Disables or re-enables the account. The last active person holding, on `node`, a role with every permission of the Node and Access groups cannot be disabled: that refuses as a conflict coded `last_node_admin`, as removing or lowering their membership there does.",
});
export type PersonUpdate = typeof PersonUpdate.Type;

export const PasswordReset = Schema.Struct({ password: Password }).annotate({
  identifier: "PasswordReset",
  description: "The person's new password: every session they had ends.",
});
export type PasswordReset = typeof PasswordReset.Type;

export const SystemBackupKind = Schema.Literals(["manual", "scheduled"]).annotate({
  identifier: "SystemBackupKind",
  description: "Only scheduled backups are pruned; manual ones stay until deleted.",
});
export type SystemBackupKind = typeof SystemBackupKind.Type;

export const SystemBackup = Schema.Struct({
  id: Ids.SystemBackupId,
  kind: SystemBackupKind,
  createdAt: Schema.DateTimeUtcFromString,
  sizeBytes: Count,
  sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
}).annotate({
  identifier: "SystemBackup",
  description:
    "One consistent copy of `alloco.db`. Secrets in it stay sealed: restoring it needs the node's key ring, which is never part of a backup.",
});
export type SystemBackup = typeof SystemBackup.Type;

export const SystemBackupList = Schema.Struct({
  backups: Schema.Array(SystemBackup),
}).annotate({ identifier: "SystemBackupList", description: "Newest first." });

export const GatewayContainerState = Schema.Literals([
  "unmanaged",
  "missing",
  "stopped",
  "paused",
  "restarting",
  "running",
  "engine_offline",
]).annotate({
  identifier: "GatewayContainerState",
  description:
    "`unmanaged`: this node runs no gateway container of its own. `missing`: it should, and none exists yet. `paused`: frozen (as a VM snapshot leaves it), serving nothing; alloco unpauses it. `restarting`: it exited and the engine is waiting to start it again.",
});
export type GatewayContainerState = typeof GatewayContainerState.Type;

export const GatewayRestart = Schema.Struct({
  at: Schema.DateTimeUtcFromString,
  reason: Schema.String,
}).annotate({
  identifier: "GatewayRestart",
  description: "A restart alloco made on its own, and why.",
});
export type GatewayRestart = typeof GatewayRestart.Type;

export const GatewayContainer = Schema.Struct({
  state: GatewayContainerState,
  image: Schema.NullOr(Schema.String),
  startedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  /** Last time alloco restarted the gateway because its admin socket stopped responding. */
  lastRestart: Schema.NullOr(GatewayRestart),
  restartsHeldSince: Schema.NullOr(Schema.DateTimeUtcFromString),
}).annotate({
  identifier: "GatewayContainer",
  description:
    "`restartsHeldSince`: when alloco stopped restarting a gateway whose admin socket kept answering nothing through three restarts in a row. It keeps serving its last configuration, but route changes wait. Cleared once the socket answers again or on `POST /v1/node/gateway/reconcile`; `null` while alloco still restarts it.",
});
export type GatewayContainer = typeof GatewayContainer.Type;

export const SystemStatus = Schema.Struct({
  version: Schema.String,
  startedAt: Schema.DateTimeUtcFromString,
  uptimeSeconds: Count,
  gateway: Schema.Struct({ container: GatewayContainer, config: GatewayStatus }),
  lastBackup: Schema.NullOr(SystemBackup),
}).annotate({ identifier: "SystemStatus", description: "Node › System: alloco and its gateway." });
export type SystemStatus = typeof SystemStatus.Type;

const bounded = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));

export const MAX_BUILD_TIMEOUT_MINUTES = 120;

export const BuildSettings = Schema.Struct({
  cpuMillis: bounded(1000, 64_000),
  memoryBytes: bounded(GiB, 128 * GiB),
  diskBytes: bounded(2 * GiB, 1024 * GiB).annotate({
    description:
      "Disk in bytes. A build's checkout and image get this much, and so does its project's build cache, so a running build can use twice this on the volumes' filesystem. Between builds, each project keeps about a quarter of it as cache.",
  }),
  timeoutMinutes: Schema.Int.check(
    Schema.isBetween({ minimum: 1, maximum: MAX_BUILD_TIMEOUT_MINUTES }),
  ),
}).annotate({
  identifier: "BuildSettings",
  description:
    "What each build gets, one build at a time: CPU in millicores and memory in bytes for its builder, which count against the organisation's budget while it runs, and its disk.",
});
export type BuildSettings = typeof BuildSettings.Type;

export const RevisedBuildSettings = Schema.Struct({
  ...BuildSettings.fields,
  revision: Revision,
}).annotate({
  identifier: "RevisedBuildSettings",
  description:
    "What each build gets, one build at a time: CPU in millicores and memory in bytes for its builder, which count against the organisation's budget while it runs, and its disk. Send the revision you read when saving. Returns `stale_revision` if the settings changed since that read.",
});
export type RevisedBuildSettings = typeof RevisedBuildSettings.Type;

export const DEFAULT_BUILD_SETTINGS: BuildSettings = {
  cpuMillis: 2000,
  memoryBytes: 4 * GiB,
  diskBytes: 20 * GiB,
  timeoutMinutes: 30,
};

export const StartSettings = Schema.Struct({
  maxConcurrentStarts: bounded(1, 64).annotate({
    description:
      "How many servers alloco starts on its own at once: after a reboot, after a crash, or when it finds one stopped that should run. Each holds its turn until it is ready. A start a person or a token asks for never waits for a turn.",
  }),
  readyTimeoutSeconds: bounded(5, 3600).annotate({
    description:
      "How long a start may take to become ready once it has its turn, unless its own readiness says otherwise. After that its turn goes to the next server, and the servers that start after it start anyway, with an alert.",
  }),
}).annotate({
  identifier: "StartSettings",
  description: "How alloco paces the starts it makes on its own.",
});
export type StartSettings = typeof StartSettings.Type;

export const RevisedStartSettings = Schema.Struct({
  ...StartSettings.fields,
  revision: Revision,
}).annotate({
  identifier: "RevisedStartSettings",
  description:
    "How alloco paces the starts it makes on its own. Send the revision you read when saving. Returns `stale_revision` if the settings changed since that read.",
});
export type RevisedStartSettings = typeof RevisedStartSettings.Type;

export const DEFAULT_START_SETTINGS: StartSettings = {
  maxConcurrentStarts: 4,
  readyTimeoutSeconds: 300,
};

export const DockerHubCredential = Schema.Struct({
  username: Schema.NullOr(Schema.String),
  hasCredential: Schema.Boolean,
  revision: Revision,
}).annotate({
  identifier: "DockerHubCredential",
  description:
    "The node's own Docker Hub account, used for every pull from `docker.io` that no organisation's `registry` integration covers, so anonymous pull limits do not stall the node. The token is write-only and never returned; `username` is `null` while none is set.",
});
export type DockerHubCredential = typeof DockerHubCredential.Type;

export const DockerHubCredentialUpdate = Schema.Struct({
  revision: Revision,
  username: Schema.NullOr(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))),
  credential: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)).annotate({
      description: "A Docker Hub password or access token: sealed when stored, never returned.",
    }),
  ),
}).annotate({
  identifier: "DockerHubCredentialUpdate",
  description:
    "Send the revision you read. `username: null` removes the account; otherwise a `credential` is required when none is set yet, and leaving it out keeps the stored one.",
});
export type DockerHubCredentialUpdate = typeof DockerHubCredentialUpdate.Type;

export const DEFAULT_SYSTEM_LOG_LIMIT = 100;
export const MAX_SYSTEM_LOG_LIMIT = 500;

export const SystemLogLevel = Schema.Literals(["DEBUG", "INFO", "WARN", "ERROR"])
  .annotate({
    identifier: "SystemLogLevel",
    description:
      "A severity bucket: `DEBUG` holds `TRACE` and `DEBUG`, `INFO` holds `INFO` and lines without a known level, and `ERROR` holds `ERROR` and `FATAL`.",
  })
  .pipe(listingChoices);
export type SystemLogLevel = typeof SystemLogLevel.Type;

export const SystemLogCursor = Schema.String.check(
  Schema.isMaxLength(128),
  Schema.isPattern(/^\d{1,16}\|[0-9a-f]{8}\|\d{1,9}$/u),
).annotate({
  identifier: "SystemLogCursor",
  description: "Opaque: where the page that answered it stopped.",
});

export const SystemLogEntry = Schema.Struct({
  timestamp: Schema.NullOr(Schema.String),
  level: Schema.NullOr(Schema.String),
  message: Schema.String,
  annotations: Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)),
  cause: Schema.NullOr(Schema.String),
  raw: Schema.String,
}).annotate({
  identifier: "SystemLogEntry",
  description:
    "One line of alloco's own log, as written: `raw` is the line itself, the rest what could be read from it (`null` where the line says nothing).",
});
export type SystemLogEntry = typeof SystemLogEntry.Type;

export const SystemLogCounts = Schema.Struct({
  debug: Count,
  info: Count,
  warn: Count,
  error: Count,
}).annotate({
  identifier: "SystemLogCounts",
  description:
    "Every kept line that matches the search, by severity bucket, whatever the levels and cursor asked.",
});
export type SystemLogCounts = typeof SystemLogCounts.Type;

export const SystemLogsResponse = Schema.Struct({
  entries: Schema.Array(SystemLogEntry),
  counts: SystemLogCounts,
  nextCursor: Schema.NullOr(SystemLogCursor),
}).annotate({
  identifier: "SystemLogsResponse",
  description:
    "One page of matching lines, newest first. `nextCursor` reads the next older page as `before`, `null` once none is left; lines logged meanwhile never shift it. Empty before alloco has written any.",
});
export type SystemLogsResponse = typeof SystemLogsResponse.Type;

export const SystemUpdateStage = Schema.Literals([
  "running",
  "rolling_back",
  "awaiting_previous",
  "done",
  "rolled_back",
]).annotate({
  identifier: "SystemUpdateStage",
  description:
    "`running`: the new release is being put in place and checked. `rolling_back` and `awaiting_previous`: it failed, and the previous release is coming back. `done` and `rolled_back` are final: the new release, or the previous one, answered ready.",
});
export type SystemUpdateStage = typeof SystemUpdateStage.Type;

export const SystemUpdateKind = Schema.Literals(["update", "restart"]).annotate({
  identifier: "SystemUpdateKind",
  description:
    "`update`: to another release. `restart`: the same release recreated from `launch.json`, so settings that apply on restart take effect.",
});
export type SystemUpdateKind = typeof SystemUpdateKind.Type;

export const SystemUpdateRecord = Schema.Struct({
  updateId: Schema.String,
  // Nodes before restarts existed (2026.12.6 and earlier) record none: theirs are all updates.
  kind: SystemUpdateKind.pipe(Schema.withDecodingDefaultKey(Effect.succeed("update" as const))),
  stage: SystemUpdateStage,
  targetVersion: Schema.String,
  failure: Schema.NullOr(Schema.String),
  updatedAt: Schema.DateTimeUtcFromString,
}).annotate({
  identifier: "SystemUpdateRecord",
  description: "The current or last update or restart, as the updater recorded it.",
});
export type SystemUpdateRecord = typeof SystemUpdateRecord.Type;

export const SystemRelease = Schema.Struct({
  version: Schema.String,
  allocoImage: Schema.String,
  gatewayImage: Schema.NullOr(Schema.String),
  builderImage: Schema.NullOr(Schema.String),
  checkedAt: Schema.DateTimeUtcFromString,
  upToDate: Schema.Boolean,
}).annotate({
  identifier: "SystemRelease",
  description:
    "The latest release the node found, every image pinned by digest. `upToDate`: it is not newer than the running node, so there is nothing to update to.",
});
export type SystemRelease = typeof SystemRelease.Type;

export const SystemUpdateStatus = Schema.Struct({
  version: Schema.String,
  supported: Schema.Boolean,
  unsupportedReason: Schema.NullOr(Schema.String),
  inProgress: Schema.Boolean,
  needsRecovery: Schema.Boolean,
  record: Schema.NullOr(SystemUpdateRecord),
  available: Schema.NullOr(SystemRelease),
}).annotate({
  identifier: "SystemUpdateStatus",
  description:
    "Self-update status for this node: whether it can update itself (`unsupportedReason` explains why not), whether an updater container is currently running (`inProgress`), whether an interrupted update needs host recovery (`needsRecovery`), the last recorded update, and the latest checked release (`null` until checked since boot).",
});
export type SystemUpdateStatus = typeof SystemUpdateStatus.Type;

export const SystemUpdateStart = Schema.Struct({
  allocoImage: Schema.optionalKey(
    Schema.NonEmptyString.annotate({
      description:
        "Digest-pinned image reference confirmed by the caller; when set, starting refuses with `update_unavailable` if the checked release changed.",
    }),
  ),
}).annotate({
  identifier: "SystemUpdateStart",
  description: "Optional confirmation pinning which checked release image to install.",
});
export type SystemUpdateStart = typeof SystemUpdateStart.Type;

export const SystemUpdateStarted = Schema.Struct({
  updateId: Schema.String,
  targetVersion: Schema.String,
  containerId: Schema.String,
}).annotate({
  identifier: "SystemUpdateStarted",
  description:
    "The updater runs beside the node in a detached sibling container: the node stops, the new release starts, and it rolls back automatically if the new release does not stay ready.",
});
export type SystemUpdateStarted = typeof SystemUpdateStarted.Type;

export { DEFAULT_NODE_SETTINGS, NODE_SETTINGS_BOUNDS };

export const NodeLogLevel = Schema.Literals([
  "trace",
  "debug",
  "info",
  "warn",
  "error",
  "fatal",
  "none",
])
  .annotate({
    identifier: "NodeLogLevel",
    description:
      "The least severe line alloco writes to its log, and exports. `none` writes no line at all.",
  })
  .pipe(listingChoices);
export type NodeLogLevel = typeof NodeLogLevel.Type;

/** Settings the running node only takes on at its next start. */
export const NodeRestartSetting = Schema.Literals([
  "otlpEndpoint",
  "otlpHeaders",
  "gatewayCpuMillis",
  "gatewayMemoryMib",
]).annotate({ identifier: "NodeRestartSetting" });
export type NodeRestartSetting = typeof NodeRestartSetting.Type;

const KeepSystemBackups = bounded(
  NODE_SETTINGS_BOUNDS.keepSystemBackups.minimum,
  NODE_SETTINGS_BOUNDS.keepSystemBackups.maximum,
).annotate({
  description:
    "How many scheduled `alloco.db` backups to keep; older ones are pruned at the next scheduled backup. Manual ones are kept until deleted. Applies live.",
});
const GatewayCpuMillis = bounded(
  NODE_SETTINGS_BOUNDS.gatewayCpuMillis.minimum,
  NODE_SETTINGS_BOUNDS.gatewayCpuMillis.maximum,
).annotate({
  description:
    "The gateway container's CPU limit, in thousandths of a CPU. Applies on restart: the gateway is recreated then, dropping traffic for a few seconds.",
});
const GatewayMemoryMib = bounded(
  NODE_SETTINGS_BOUNDS.gatewayMemoryMib.minimum,
  NODE_SETTINGS_BOUNDS.gatewayMemoryMib.maximum,
).annotate({
  description:
    "The gateway container's memory limit, in MiB. Applies on restart: the gateway is recreated then, dropping traffic for a few seconds.",
});

export const NodeRestart = Schema.Struct({
  supported: Schema.Boolean,
  unsupportedReason: Schema.NullOr(Schema.String),
}).annotate({
  identifier: "NodeRestart",
  description:
    "Whether this node can restart itself from the panel, CLI or MCP: only a node installed with install.sh (it has a `launch.json`) can. `unsupportedReason` says why not.",
});
export type NodeRestart = typeof NodeRestart.Type;

export const NodeSettings = Schema.Struct({
  logLevel: NodeLogLevel.annotate({
    description: "The least severe line alloco writes to its log, and exports. Applies live.",
  }),
  keepSystemBackups: KeepSystemBackups,
  nodeName: Schema.NullOr(Schema.String).annotate({
    description:
      "The name the node shows itself by; `null` shows `hostName`, the host's own name. Applies live, except to exported telemetry, whose `host.name` takes it on restart.",
  }),
  hostName: Schema.String.annotate({ description: "The host's name: the default `nodeName`." }),
  otlpEndpoint: Schema.NullOr(Schema.String).annotate({
    description:
      "The OTLP/HTTP collector alloco exports traces, metrics and logs to (`/v1/traces`, `/v1/metrics` and `/v1/logs` are appended); `null` exports nothing. Applies on restart.",
  }),
  hasOtlpHeaders: Schema.Boolean.annotate({
    description:
      "Whether headers are stored for the OTLP exports. They are write-only: never returned. Applies on restart.",
  }),
  gatewayCpuMillis: GatewayCpuMillis,
  gatewayMemoryMib: GatewayMemoryMib,
  pendingRestart: Schema.Array(NodeRestartSetting).annotate({
    description:
      "Saved settings this node does not run with yet: they apply once it restarts (`POST /v1/system/restart`).",
  }),
  restart: NodeRestart,
  host: Schema.NullOr(
    Schema.Struct({
      cpuMillis: Schema.Int.annotate({ description: "CPUs the host has, in thousandths." }),
      memoryMib: Schema.Int.annotate({ description: "Memory the host has, in MiB." }),
    }),
  ).annotate({
    description:
      "What the host has in all, as Docker reports it: the most the gateway's limits can use. `null` while Docker does not answer.",
  }),
  revision: Revision,
}).annotate({
  identifier: "NodeSettings",
  description:
    "How this node runs: its log level, backups kept and name apply live; the OTLP exporter and gateway limits on restart (`pendingRestart` lists those saved but not running yet). Send the revision you read when saving. Returns `stale_revision` if the settings changed since that read.",
});
export type NodeSettings = typeof NodeSettings.Type;

export const NodeSettingsUpdate = Schema.Struct({
  revision: Revision,
  logLevel: Schema.optionalKey(NodeLogLevel),
  keepSystemBackups: Schema.optionalKey(KeepSystemBackups),
  nodeName: Schema.optionalKey(
    Schema.NullOr(Schema.String).annotate({
      description: `Up to ${NODE_SETTINGS_BOUNDS.nodeName.maxLength} characters; \`null\` goes back to the host's name.`,
    }),
  ),
  otlpEndpoint: Schema.optionalKey(
    Schema.NullOr(Schema.String).annotate({
      description:
        "An `http://` or `https://` URL without credentials (send those as `otlpHeaders`); `null` stops exporting.",
    }),
  ),
  otlpHeaders: Schema.optionalKey(
    Schema.NullOr(Schema.String).annotate({
      description:
        "Comma-separated `Key=Value` pairs sent with every export, such as `Authorization=Bearer …`: sealed when stored, never returned. `null` removes them; leaving it out keeps the stored ones.",
    }),
  ),
  gatewayCpuMillis: Schema.optionalKey(GatewayCpuMillis),
  gatewayMemoryMib: Schema.optionalKey(GatewayMemoryMib),
}).annotate({
  identifier: "NodeSettingsUpdate",
  description:
    "Send the revision you read and only the settings to change; the rest keep their value.",
});
export type NodeSettingsUpdate = typeof NodeSettingsUpdate.Type;

export const SystemRestartStarted = Schema.Struct({
  restartId: Schema.String,
  containerId: Schema.String,
}).annotate({
  identifier: "SystemRestartStarted",
  description:
    "The updater runs beside the node in a detached sibling container: it recreates the node from `launch.json` with the same release, waits for it to answer ready, and brings the node back as it ran before if it does not. Follow it with `GET /v1/system/update`, whose `record` then has `kind: restart`.",
});
export type SystemRestartStarted = typeof SystemRestartStarted.Type;
