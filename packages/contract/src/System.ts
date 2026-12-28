import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { Password, PersonSummary, Username } from "./Access.ts";
import { cursorList } from "./Events.ts";
import { GatewayStatus } from "./Gateway.ts";
import * as Ids from "./Ids.ts";
import { Bytes, Revision, listingChoices } from "./Scalars.ts";

const { GiB } = Bytes;

/** Bounds and defaults of the node settings, shared by the server, the CLI and the panel. */
export const NodeSettingsDefaults = {
  NODE_SETTINGS_BOUNDS: {
    keepSystemBackups: { minimum: 1, maximum: 100_000 },
    nodeName: { maxLength: 63 },
    otlpEndpoint: { maxLength: 2048 },
    otlpHeaders: { maxLength: 8192 },
    gatewayCpuMillis: { minimum: 100, maximum: 64_000 },
    gatewayMemoryMib: { minimum: 128, maximum: 65_536 },
  },
  DEFAULT_NODE_SETTINGS: {
    logLevel: "info",
    keepSystemBackups: 7,
    gatewayCpuMillis: 2000,
    gatewayMemoryMib: 1024,
  },
} as const;

const { DEFAULT_NODE_SETTINGS, NODE_SETTINGS_BOUNDS } = NodeSettingsDefaults;

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const Person = Schema.Struct({
  ...PersonSummary.fields,
  nodeMembership: Schema.NullOr(
    Schema.Struct({ id: Ids.MembershipId, roleId: Ids.RoleId }),
  ).annotate({
    description:
      "Role assigned to this person on the `node` scope (such as Node Admin), or `null` if none.",
  }),
  disabled: Schema.Boolean,
  createdAt: Schema.DateTimeUtcFromString,
  activeSessionCount: Count,
}).annotate({
  identifier: "Person",
  description:
    "Local user account. Disabling an account revokes all its sessions and tokens and prevents sign-in while preserving its username and memberships.",
});
export type Person = typeof Person.Type;

export const PersonList = cursorList(
  "PersonList",
  "people",
  Person,
  "All user accounts, ordered oldest first.",
);

export const PersonCreate = Schema.Struct({
  username: Username,
  password: Password,
}).annotate({
  identifier: "PersonCreate",
  description:
    "Creates a new user account with an initial password. New accounts have no memberships until granted.",
});
export type PersonCreate = typeof PersonCreate.Type;

export const PersonUpdate = Schema.Struct({
  disabled: Schema.Boolean,
}).annotate({
  identifier: "PersonUpdate",
  description:
    "Disables or re-enables the account. Disabling the last active node admin returns `last_node_admin`.",
});
export type PersonUpdate = typeof PersonUpdate.Type;

export const PasswordReset = Schema.Struct({ password: Password }).annotate({
  identifier: "PasswordReset",
  description: "Sets a new password and revokes all active sessions for the account.",
});
export type PasswordReset = typeof PasswordReset.Type;

export const SystemBackupKind = Schema.Literals(["manual", "scheduled"]).annotate({
  identifier: "SystemBackupKind",
  description:
    "Scheduled backups are pruned by retention policy; manual backups remain until deleted.",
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
    "Consistent snapshot of `alloco.db`. Stored secrets remain encrypted and require the node's `master.key` (never included in backups) to restore.",
});
export type SystemBackup = typeof SystemBackup.Type;

export const SystemBackupList = Schema.Struct({
  backups: Schema.Array(SystemBackup),
}).annotate({
  identifier: "SystemBackupList",
  description: "System backups ordered newest first.",
});

export const SystemBackupS3 = Schema.Struct({
  endpoint: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2048)).annotate({
    description: "S3 `http(s)://` origin without a path.",
  }),
  region: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
  bucket: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)),
  prefix: Schema.String.check(Schema.isMaxLength(400)).annotate({
    description:
      "Folder inside the bucket, or an empty string for its root. Alloco adds the installation ID below it, so several nodes can share one bucket and prefix.",
  }),
  accessKeyId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
}).annotate({
  identifier: "SystemBackupS3",
  description:
    "S3 bucket that receives a copy of every `alloco.db` backup. It belongs to the node and is separate from organisation S3 integrations.",
});
export type SystemBackupS3 = typeof SystemBackupS3.Type;

export const SystemBackupS3Update = Schema.Struct({
  ...SystemBackupS3.fields,
  secretAccessKey: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)).annotate({
      description:
        "Encrypted at rest and never returned. Required on initial setup; omit to keep the stored key.",
    }),
  ),
}).annotate({ identifier: "SystemBackupS3Update" });
export type SystemBackupS3Update = typeof SystemBackupS3Update.Type;

export const OffsiteBackups = Schema.Struct({
  destination: Schema.NullOr(SystemBackupS3).annotate({
    description: "`null` when off-site backups are not configured.",
  }),
  folder: Schema.String.annotate({
    description:
      "Folder in the bucket that holds this node's copies, ending in the installation ID.",
  }),
  checkedAt: Schema.NullOr(Schema.DateTimeUtcFromString).annotate({
    description: "When alloco last compared the bucket with the local backups.",
  }),
  newest: Schema.NullOr(SystemBackup).annotate({
    description: "Newest complete copy found in the bucket.",
  }),
  copies: Count,
  problem: Schema.NullOr(
    Schema.Struct({ since: Schema.DateTimeUtcFromString, detail: Schema.String }),
  ).annotate({
    description:
      "Why the last pass failed, or `null` if it succeeded. Local backups continue either way, and alloco retries every hour.",
  }),
}).annotate({
  identifier: "OffsiteBackups",
  description:
    "Status of the off-site `alloco.db` copies, as of the last pass. Reading it does not contact the bucket.",
});
export type OffsiteBackups = typeof OffsiteBackups.Type;

export const OffsiteTest = Schema.Struct({
  ok: Schema.Boolean,
  detail: Schema.NullOr(Schema.String),
}).annotate({
  identifier: "OffsiteTest",
  description:
    "Result of writing, reading, listing and deleting a small test object. `detail` says what failed.",
});
export type OffsiteTest = typeof OffsiteTest.Type;

const KeyFingerprint = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)).annotate({
  description: "Identifies the master key without revealing it.",
});

export const MasterKeyStatus = Schema.Struct({
  fingerprint: KeyFingerprint,
  installationId: Schema.String,
  masterKeyBackedUpAt: Schema.NullOr(Schema.DateTimeUtcFromString).annotate({
    description: "When an admin last confirmed a saved copy, or `null` if never.",
  }),
}).annotate({
  identifier: "MasterKeyStatus",
  description:
    "Whether an admin saved a copy of `master.key`. The key never changes and is never included in database backups. Without it, the secrets in a restored database cannot be decrypted.",
});
export type MasterKeyStatus = typeof MasterKeyStatus.Type;

export const MasterKeyExport = Schema.Struct({
  password: Schema.String.check(Schema.isMaxLength(1024)).annotate({
    description: "The caller's own account password.",
  }),
}).annotate({ identifier: "MasterKeyExport" });
export type MasterKeyExport = typeof MasterKeyExport.Type;

export const MasterKey = Schema.Struct({
  key: Schema.String.annotate({ description: "Contents of `master.key`: 64 hex digits." }),
  fingerprint: KeyFingerprint,
  installationId: Schema.String,
}).annotate({ identifier: "MasterKey" });
export type MasterKey = typeof MasterKey.Type;

export const MasterKeyConfirm = Schema.Union([
  Schema.Struct({
    key: Schema.String.check(Schema.isMaxLength(256)).annotate({
      description: "The saved copy itself. Surrounding whitespace is ignored.",
    }),
  }),
  Schema.Struct({ fingerprint: KeyFingerprint }),
]).annotate({
  identifier: "MasterKeyConfirm",
  description: "The saved key, or the fingerprint saved with it.",
});
export type MasterKeyConfirm = typeof MasterKeyConfirm.Type;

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
    "Managed gateway container state. `unmanaged`: external gateway. `missing`: managed container not created yet. `paused`: container is paused (alloco unpauses it). `restarting`: exited and awaiting runtime restart.",
});
export type GatewayContainerState = typeof GatewayContainerState.Type;

export const GatewayRestart = Schema.Struct({
  at: Schema.DateTimeUtcFromString,
  reason: Schema.String,
}).annotate({
  identifier: "GatewayRestart",
  description: "Automatic gateway restart recorded by alloco.",
});
export type GatewayRestart = typeof GatewayRestart.Type;

export const GatewayContainer = Schema.Struct({
  state: GatewayContainerState,
  image: Schema.NullOr(Schema.String),
  startedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  lastRestart: Schema.NullOr(GatewayRestart),
  restartsHeldSince: Schema.NullOr(Schema.DateTimeUtcFromString),
}).annotate({
  identifier: "GatewayContainer",
  description:
    "Managed gateway container status. `restartsHeldSince` is set after three consecutive automatic restarts fail to restore admin socket connectivity; route updates pause until the socket responds or `POST /v1/node/gateway/reconcile` runs.",
});
export type GatewayContainer = typeof GatewayContainer.Type;

export const SystemStatus = Schema.Struct({
  version: Schema.String,
  startedAt: Schema.DateTimeUtcFromString,
  uptimeSeconds: Count,
  gateway: Schema.Struct({ container: GatewayContainer, config: GatewayStatus }),
  lastBackup: Schema.NullOr(SystemBackup),
}).annotate({
  identifier: "SystemStatus",
  description: "Node, gateway, and system backup status.",
});
export type SystemStatus = typeof SystemStatus.Type;

const bounded = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));

export const MAX_BUILD_TIMEOUT_MINUTES = 120;

export const BuildSettings = Schema.Struct({
  cpuMillis: bounded(1000, 64_000),
  memoryBytes: bounded(GiB, 128 * GiB),
  diskBytes: bounded(2 * GiB, 1024 * GiB).annotate({
    description:
      "Disk limit in bytes for both the build checkout/image and the project build cache (an active build can use up to twice this amount). Between builds, each project retains roughly one quarter as cache.",
  }),
  timeoutMinutes: Schema.Int.check(
    Schema.isBetween({ minimum: 1, maximum: MAX_BUILD_TIMEOUT_MINUTES }),
  ),
}).annotate({
  identifier: "BuildSettings",
  description:
    "Per-build resource limits (one build runs at a time). Builder CPU (millicores) and memory (bytes) count against the organisation budget while running.",
});
export type BuildSettings = typeof BuildSettings.Type;

export const RevisedBuildSettings = Schema.Struct({
  ...BuildSettings.fields,
  revision: Revision,
}).annotate({
  identifier: "RevisedBuildSettings",
  description:
    "Per-build resource limits with optimistic concurrency revision. Send the last read `revision` when updating; returns `stale_revision` on concurrent edits.",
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
      "Maximum number of automatic server starts (reboot recovery, crash restarts, reconciliation) running concurrently until ready. Manual starts bypass this queue.",
  }),
  readyTimeoutSeconds: bounded(5, 3600).annotate({
    description:
      "Default seconds a server has to become ready once its start slot begins. After timeout, alloco raises an alert, the slot moves on and dependent servers start anyway.",
  }),
}).annotate({
  identifier: "StartSettings",
  description: "Concurrency and readiness timeout settings for automatic server starts.",
});
export type StartSettings = typeof StartSettings.Type;

export const RevisedStartSettings = Schema.Struct({
  ...StartSettings.fields,
  revision: Revision,
}).annotate({
  identifier: "RevisedStartSettings",
  description:
    "Automatic start settings with optimistic concurrency revision. Send the last read `revision` when updating; returns `stale_revision` on concurrent edits.",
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
    "Node-wide Docker Hub fallback credential used for `docker.io` pulls when an organisation has no `registry` integration for Docker Hub. The secret is write-only; `username` is `null` when unset.",
});
export type DockerHubCredential = typeof DockerHubCredential.Type;

export const DockerHubCredentialUpdate = Schema.Struct({
  revision: Revision,
  username: Schema.NullOr(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))),
  credential: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)).annotate({
      description: "Docker Hub password or access token, encrypted at rest and never returned.",
    }),
  ),
}).annotate({
  identifier: "DockerHubCredentialUpdate",
  description:
    "Updates or removes the node Docker Hub credential. Pass `username: null` to clear it. `credential` is required on initial setup and optional when updating only `username`.",
});
export type DockerHubCredentialUpdate = typeof DockerHubCredentialUpdate.Type;

export const DEFAULT_SYSTEM_LOG_LIMIT = 100;
export const MAX_SYSTEM_LOG_LIMIT = 500;

export const SystemLogLevel = Schema.Literals(["DEBUG", "INFO", "WARN", "ERROR"])
  .annotate({
    identifier: "SystemLogLevel",
    description:
      "Log severity bucket. `DEBUG` includes `TRACE` and `DEBUG`; `INFO` includes `INFO` and unlabeled lines; `ERROR` includes `ERROR` and `FATAL`.",
  })
  .pipe(listingChoices);
export type SystemLogLevel = typeof SystemLogLevel.Type;

export const SystemLogCursor = Schema.String.check(
  Schema.isMaxLength(128),
  Schema.isPattern(/^\d{1,16}\|[0-9a-f]{8}\|\d{1,9}$/u),
).annotate({
  identifier: "SystemLogCursor",
  description: "Opaque pagination cursor from the previous system log page.",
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
    "Single line from the node log. `raw` is the unparsed line; parsed fields are `null` when absent.",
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
    "Total retained log entries matching the search query per severity bucket, independent of level filters or cursor.",
});
export type SystemLogCounts = typeof SystemLogCounts.Type;

export const SystemLogsResponse = Schema.Struct({
  entries: Schema.Array(SystemLogEntry),
  counts: SystemLogCounts,
  nextCursor: Schema.NullOr(SystemLogCursor),
}).annotate({
  identifier: "SystemLogsResponse",
  description:
    "Matching node log entries, newest first. Pass `nextCursor` as `before` to fetch older entries; `null` means there are no more.",
});
export type SystemLogsResponse = typeof SystemLogsResponse.Type;

export const SystemUpdateStage = Schema.Literals([
  "running",
  "rolling_back",
  "done",
  "rolled_back",
]).annotate({
  identifier: "SystemUpdateStage",
  description:
    "The updater installs and checks the candidate (`running`) or restores the previous release (`rolling_back`). The result is `done` or `rolled_back`. Cleanup can still be pending at `done`. Check `inProgress` and `needsRecovery` on the update status.",
});
export type SystemUpdateStage = typeof SystemUpdateStage.Type;

export const SystemUpdateKind = Schema.Literals(["update", "restart"]).annotate({
  identifier: "SystemUpdateKind",
  description:
    "`update` upgrades to a new release; `restart` recreates the same release from `launch.json` to apply pending settings.",
});
export type SystemUpdateKind = typeof SystemUpdateKind.Type;

export const SystemUpdateRecord = Schema.Struct({
  updateId: Schema.String,
  // Releases through 2026.12.6 wrote records without `kind`; default those legacy records to "update".
  kind: SystemUpdateKind.pipe(Schema.withDecodingDefaultKey(Effect.succeed("update" as const))),
  stage: SystemUpdateStage,
  targetVersion: Schema.String,
  failure: Schema.NullOr(Schema.String),
  updatedAt: Schema.DateTimeUtcFromString,
}).annotate({
  identifier: "SystemUpdateRecord",
  description: "State of the current or most recent update or restart recorded by the updater.",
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
    "Latest checked release with digest-pinned image references. `upToDate` is true when the running node is already on this release or newer.",
});
export type SystemRelease = typeof SystemRelease.Type;

export const HostCommands = Schema.Struct({
  resume: Schema.String.annotate({ description: "Resumes an interrupted update or restart." }),
  resumeBack: Schema.String.annotate({
    description:
      "Goes back to how the node ran before it instead. Absent when that is not possible.",
  }).pipe(Schema.optionalKey),
  updaterLog: Schema.String.annotate({ description: "Prints what the last updater wrote." }),
}).annotate({
  identifier: "HostCommands",
  description:
    "Commands to run as root on the node's host. They also work while the node is down. Each names the `alloco` command by its path.",
});
export type HostCommands = typeof HostCommands.Type;

export const SystemUpdateStatus = Schema.Struct({
  version: Schema.String,
  supported: Schema.Boolean,
  unsupportedReason: Schema.NullOr(Schema.String),
  inProgress: Schema.Boolean,
  needsRecovery: Schema.Boolean,
  record: Schema.NullOr(SystemUpdateRecord),
  available: Schema.NullOr(SystemRelease),
  hostCommands: Schema.NullOr(HostCommands),
}).annotate({
  identifier: "SystemUpdateStatus",
  description:
    "Self-update status for this node: whether self-updates are supported (`unsupportedReason` explains why not), whether an updater is running (`inProgress`), whether an interrupted update needs host recovery (`needsRecovery`), the latest update record, the latest checked release (`null` until checked since boot), and the commands for its host (`null` when self-updates need an `install.sh` installation).",
});
export type SystemUpdateStatus = typeof SystemUpdateStatus.Type;

export const SystemUpdateStart = Schema.Struct({
  allocoImage: Schema.optionalKey(
    Schema.NonEmptyString.annotate({
      description:
        "Optional digest-pinned image reference to confirm; returns `update_unavailable` if the checked release changed.",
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
    "Updater launched in a detached sibling container. It stops the node, starts the new release, and automatically rolls back if readiness fails.",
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
      "Minimum log severity written to the node log and exported via OTLP. `none` disables logging.",
  })
  .pipe(listingChoices);
export type NodeLogLevel = typeof NodeLogLevel.Type;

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
    "Number of scheduled `alloco.db` backups to retain; older scheduled backups are pruned on the next scheduled run. Manual backups are kept on the node until deleted. An off-site bucket keeps this many scheduled and this many manual copies. Applies immediately.",
});
const GatewayCpuMillis = bounded(
  NODE_SETTINGS_BOUNDS.gatewayCpuMillis.minimum,
  NODE_SETTINGS_BOUNDS.gatewayCpuMillis.maximum,
).annotate({
  description:
    "Gateway container CPU limit in millicores. Takes effect on node restart (briefly interrupting gateway traffic while recreated).",
});
const GatewayMemoryMib = bounded(
  NODE_SETTINGS_BOUNDS.gatewayMemoryMib.minimum,
  NODE_SETTINGS_BOUNDS.gatewayMemoryMib.maximum,
).annotate({
  description:
    "Gateway container memory limit in MiB. Takes effect on node restart (briefly interrupting gateway traffic while recreated).",
});

export const NodeRestart = Schema.Struct({
  supported: Schema.Boolean,
  unsupportedReason: Schema.NullOr(Schema.String),
}).annotate({
  identifier: "NodeRestart",
  description:
    "Whether this node supports self-restart via the API (requires an `install.sh` installation with `launch.json`). `unsupportedReason` explains why not.",
});
export type NodeRestart = typeof NodeRestart.Type;

export const NodeSettings = Schema.Struct({
  logLevel: NodeLogLevel.annotate({
    description: "Minimum log severity written and exported. Applies immediately.",
  }),
  keepSystemBackups: KeepSystemBackups,
  systemBackupS3: Schema.NullOr(SystemBackupS3).annotate({
    description:
      "Where copies of the `alloco.db` backups are uploaded, or `null` if they stay on this node. The secret access key is never returned. Applies immediately.",
  }),
  nodeName: Schema.NullOr(Schema.String).annotate({
    description:
      "Custom node display name, or `null` to use `hostName`. Applies immediately (telemetry `host.name` updates on restart).",
  }),
  hostName: Schema.String.annotate({
    description: "Host machine name used as the default `nodeName`.",
  }),
  otlpEndpoint: Schema.NullOr(Schema.String).annotate({
    description:
      "Base OTLP/HTTP collector URL (`/v1/traces`, `/v1/metrics`, `/v1/logs` are appended), or `null` to disable export. Applies on restart.",
  }),
  hasOtlpHeaders: Schema.Boolean.annotate({
    description:
      "True when OTLP export headers are stored (write-only, never returned). Applies on restart.",
  }),
  gatewayCpuMillis: GatewayCpuMillis,
  gatewayMemoryMib: GatewayMemoryMib,
  pendingRestart: Schema.Array(NodeRestartSetting).annotate({
    description:
      "Saved settings that require a node restart (`POST /v1/system/restart`) to take effect.",
  }),
  restart: NodeRestart,
  host: Schema.NullOr(
    Schema.Struct({
      cpuMillis: Schema.Int.annotate({ description: "Total host CPU capacity in millicores." }),
      memoryMib: Schema.Int.annotate({ description: "Total host memory capacity in MiB." }),
    }),
  ).annotate({
    description:
      "Host capacity reported by the container runtime (upper bound for gateway limits), or `null` if unavailable.",
  }),
  revision: Revision,
}).annotate({
  identifier: "NodeSettings",
  description:
    "Node configuration. `logLevel`, `keepSystemBackups`, `systemBackupS3` and `nodeName` apply immediately; OTLP and gateway limits apply on restart (`pendingRestart`). Send the last read `revision` when updating.",
});
export type NodeSettings = typeof NodeSettings.Type;

export const NodeSettingsUpdate = Schema.Struct({
  revision: Revision,
  logLevel: Schema.optionalKey(NodeLogLevel),
  keepSystemBackups: Schema.optionalKey(KeepSystemBackups),
  systemBackupS3: Schema.optionalKey(
    Schema.NullOr(SystemBackupS3Update).annotate({
      description:
        "Replaces the off-site destination. Pass `null` to stop uploading; copies already in the bucket stay there.",
    }),
  ),
  nodeName: Schema.optionalKey(
    Schema.NullOr(Schema.String).annotate({
      description: `Up to ${NODE_SETTINGS_BOUNDS.nodeName.maxLength} characters, or \`null\` to revert to the host name.`,
    }),
  ),
  otlpEndpoint: Schema.optionalKey(
    Schema.NullOr(Schema.String).annotate({
      description:
        "`http://` or `https://` URL without embedded credentials (pass credentials in `otlpHeaders`), or `null` to disable export.",
    }),
  ),
  otlpHeaders: Schema.optionalKey(
    Schema.NullOr(Schema.String).annotate({
      description:
        "Comma-separated `Key=Value` headers sent with OTLP exports (for example `Authorization=Bearer …`), encrypted at rest and never returned. Pass `null` to clear; omit to keep existing headers.",
    }),
  ),
  gatewayCpuMillis: Schema.optionalKey(GatewayCpuMillis),
  gatewayMemoryMib: Schema.optionalKey(GatewayMemoryMib),
}).annotate({
  identifier: "NodeSettingsUpdate",
  description:
    "Partial update for node settings. Send the last read `revision` and only the fields to change.",
});
export type NodeSettingsUpdate = typeof NodeSettingsUpdate.Type;

export const SystemRestartStarted = Schema.Struct({
  restartId: Schema.String,
  containerId: Schema.String,
}).annotate({
  identifier: "SystemRestartStarted",
  description:
    'Updater launched in a detached sibling container to recreate the node from `launch.json`, verify readiness, and roll back if startup fails. Poll `GET /v1/system/update` (`record.kind === "restart"`) for status.',
});
export type SystemRestartStarted = typeof SystemRestartStarted.Type;
