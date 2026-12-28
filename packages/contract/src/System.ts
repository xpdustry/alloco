import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { Password, PersonSummary, Username } from "./Access.ts";
import { GiB } from "./Bytes.ts";
import { Cursor } from "./Events.ts";
import { GatewayStatus } from "./Gateway.ts";
import * as Ids from "./Ids.ts";
import { DEFAULT_NODE_SETTINGS, NODE_SETTINGS_BOUNDS } from "./NodeSettings.ts";
import { Revision, listingChoices } from "./Scalars.ts";

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const Person = Schema.Struct({
  ...PersonSummary.fields,
  nodeMembership: Schema.NullOr(
    Schema.Struct({ id: Ids.MembershipId, roleId: Ids.RoleId }),
  ).annotate({
    description: "Role on `node`, or `null`.",
  }),
  disabled: Schema.Boolean,
  createdAt: Schema.DateTimeUtcFromString,
  activeSessionCount: Count,
}).annotate({
  identifier: "Person",
  description:
    "Disabling revokes sessions and tokens and blocks sign-in while keeping username and memberships.",
});
export type Person = typeof Person.Type;

export const PersonList = Schema.Struct({
  cursor: Cursor,
  people: Schema.Array(Person),
}).annotate({ identifier: "PersonList", description: "Oldest first." });

export const PersonCreate = Schema.Struct({
  username: Username,
  password: Password,
}).annotate({
  identifier: "PersonCreate",
  description: "New accounts have no memberships until granted.",
});

export const PersonUpdate = Schema.Struct({
  disabled: Schema.Boolean,
}).annotate({
  identifier: "PersonUpdate",
  description: "Disabling the last active node admin returns `last_node_admin`.",
});
export type PersonUpdate = typeof PersonUpdate.Type;

export const PasswordReset = Schema.Struct({ password: Password }).annotate({
  identifier: "PasswordReset",
  description: "Sets a new password and revokes active sessions.",
});

export const SystemBackupKind = Schema.Literals(["manual", "scheduled"]).annotate({
  identifier: "SystemBackupKind",
  description: "`scheduled` backups follow retention; `manual` backups stay until deleted.",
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
    "Snapshot of `alloco.db`. Secrets stay encrypted and need `master.key` (never included) to restore.",
});
export type SystemBackup = typeof SystemBackup.Type;

export const SystemBackupList = Schema.Struct({
  backups: Schema.Array(SystemBackup),
}).annotate({
  identifier: "SystemBackupList",
  description: "Newest first.",
});

export const SystemBackupS3 = Schema.Struct({
  endpoint: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2048)).annotate({
    description: "S3 `http(s)://` origin without a path.",
  }),
  region: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
  bucket: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)),
  prefix: Schema.String.check(Schema.isMaxLength(400)).annotate({
    description:
      "Bucket folder, or empty for root. Alloco appends the installation ID so nodes can share a bucket.",
  }),
  accessKeyId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
}).annotate({
  identifier: "SystemBackupS3",
  description: "Node S3 bucket for `alloco.db` copies (separate from org S3 integrations).",
});
export type SystemBackupS3 = typeof SystemBackupS3.Type;

export const SystemBackupS3Update = Schema.Struct({
  ...SystemBackupS3.fields,
  secretAccessKey: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)).annotate({
      description: "Write-only, encrypted at rest. Required on setup; omit to keep.",
    }),
  ),
}).annotate({ identifier: "SystemBackupS3Update" });
export type SystemBackupS3Update = typeof SystemBackupS3Update.Type;

export const OffsiteBackups = Schema.Struct({
  destination: Schema.NullOr(SystemBackupS3).annotate({
    description: "`null` when not configured.",
  }),
  folder: Schema.String.annotate({
    description: "Bucket folder holding this node's copies.",
  }),
  checkedAt: Schema.NullOr(Schema.DateTimeUtcFromString).annotate({
    description: "Last comparison with local backups.",
  }),
  newest: Schema.NullOr(SystemBackup).annotate({
    description: "Newest complete copy in the bucket.",
  }),
  copies: Count,
  problem: Schema.NullOr(
    Schema.Struct({ since: Schema.DateTimeUtcFromString, detail: Schema.String }),
  ).annotate({
    description:
      "Last pass failure, or `null` on success. Local backups continue and retries run hourly.",
  }),
}).annotate({
  identifier: "OffsiteBackups",
  description: "Last known off-site status; reading does not contact the bucket.",
});
export type OffsiteBackups = typeof OffsiteBackups.Type;

export const OffsiteTest = Schema.Struct({
  ok: Schema.Boolean,
  detail: Schema.NullOr(Schema.String),
}).annotate({
  identifier: "OffsiteTest",
  description: "Write, read, list and delete test result. `detail` explains failures.",
});
export type OffsiteTest = typeof OffsiteTest.Type;

const KeyFingerprint = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)).annotate({
  description: "Identifies the master key without revealing it.",
});

export const MasterKeyStatus = Schema.Struct({
  fingerprint: KeyFingerprint,
  installationId: Schema.String,
  masterKeyBackedUpAt: Schema.NullOr(Schema.DateTimeUtcFromString).annotate({
    description: "When an admin last confirmed a copy, or `null`.",
  }),
}).annotate({
  identifier: "MasterKeyStatus",
  description:
    "Master key backup status. Never included in DB backups; required to decrypt secrets after restore.",
});
export type MasterKeyStatus = typeof MasterKeyStatus.Type;

export const MasterKeyExport = Schema.Struct({
  password: Schema.String.check(Schema.isMaxLength(1024)).annotate({
    description: "Caller's account password.",
  }),
}).annotate({ identifier: "MasterKeyExport" });

export const MasterKey = Schema.Struct({
  key: Schema.String.annotate({ description: "64 hex digits." }),
  fingerprint: KeyFingerprint,
  installationId: Schema.String,
}).annotate({ identifier: "MasterKey" });
export type MasterKey = typeof MasterKey.Type;

export const MasterKeyConfirm = Schema.Union([
  Schema.Struct({
    key: Schema.String.check(Schema.isMaxLength(256)).annotate({
      description: "Saved key (surrounding whitespace ignored).",
    }),
  }),
  Schema.Struct({ fingerprint: KeyFingerprint }),
]).annotate({
  identifier: "MasterKeyConfirm",
  description: "Saved key or its fingerprint.",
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
    "`unmanaged`: external. `missing`: not created. `paused`: paused (auto-unpaused). `restarting`: awaiting restart.",
});
export type GatewayContainerState = typeof GatewayContainerState.Type;

export const GatewayRestart = Schema.Struct({
  at: Schema.DateTimeUtcFromString,
  reason: Schema.String,
}).annotate({
  identifier: "GatewayRestart",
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
    "`restartsHeldSince` is set after 3 failed automatic restarts; route updates pause until the socket responds or reconcile runs.",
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
});
export type SystemStatus = typeof SystemStatus.Type;

const bounded = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));

const MAX_BUILD_TIMEOUT_MINUTES = 120;

export const BuildSettings = Schema.Struct({
  cpuMillis: bounded(1000, 64_000),
  memoryBytes: bounded(GiB, 128 * GiB),
  diskBytes: bounded(2 * GiB, 1024 * GiB).annotate({
    description:
      "Disk limit in bytes for checkout/image and project cache (active build may use up to 2x; ~1/4 retained as cache).",
  }),
  timeoutMinutes: Schema.Int.check(
    Schema.isBetween({ minimum: 1, maximum: MAX_BUILD_TIMEOUT_MINUTES }),
  ),
}).annotate({
  identifier: "BuildSettings",
  description:
    "Per-build limits (one build at a time). CPU (millicores) and memory (bytes) count against the org budget while running.",
});
export type BuildSettings = typeof BuildSettings.Type;

export const RevisedBuildSettings = Schema.Struct({
  ...BuildSettings.fields,
  revision: Revision,
}).annotate({
  identifier: "RevisedBuildSettings",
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
    description: "Max concurrent automatic starts until ready (manual starts bypass).",
  }),
  readyTimeoutSeconds: bounded(5, 3600).annotate({
    description:
      "Default readiness timeout in seconds. After timeout, an alert is raised, the slot moves on and dependents start anyway.",
  }),
}).annotate({
  identifier: "StartSettings",
});
export type StartSettings = typeof StartSettings.Type;

export const RevisedStartSettings = Schema.Struct({
  ...StartSettings.fields,
  revision: Revision,
}).annotate({
  identifier: "RevisedStartSettings",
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
    "Node fallback for `docker.io` pulls when an org has no Docker Hub integration. Secret is write-only; `username` is `null` when unset.",
});
export type DockerHubCredential = typeof DockerHubCredential.Type;

export const DockerHubCredentialUpdate = Schema.Struct({
  revision: Revision,
  username: Schema.NullOr(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))),
  credential: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)).annotate({
      description: "Docker Hub password or token (write-only, encrypted at rest).",
    }),
  ),
}).annotate({
  identifier: "DockerHubCredentialUpdate",
  description:
    "Pass `username: null` to clear. `credential` is required on setup and optional when updating `username`.",
});
export type DockerHubCredentialUpdate = typeof DockerHubCredentialUpdate.Type;

export const DEFAULT_SYSTEM_LOG_LIMIT = 100;
export const MAX_SYSTEM_LOG_LIMIT = 500;

export const SystemLogLevel = Schema.Literals(["DEBUG", "INFO", "WARN", "ERROR"])
  .annotate({
    identifier: "SystemLogLevel",
    description: "`DEBUG` includes TRACE; `INFO` includes unlabeled lines; `ERROR` includes FATAL.",
  })
  .pipe(listingChoices);
export type SystemLogLevel = typeof SystemLogLevel.Type;

export const SystemLogCursor = Schema.String.check(
  Schema.isMaxLength(128),
  Schema.isPattern(/^\d{1,16}\|[0-9a-f]{8}\|\d{1,9}$/u),
).annotate({
  identifier: "SystemLogCursor",
  description: "Pagination cursor from the previous page.",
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
  description: "`raw` is unparsed; parsed fields are `null` when absent.",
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
    "Total retained entries matching `search` per bucket, ignoring level filters and cursor.",
});
export type SystemLogCounts = typeof SystemLogCounts.Type;

export const SystemLogsResponse = Schema.Struct({
  entries: Schema.Array(SystemLogEntry),
  counts: SystemLogCounts,
  nextCursor: Schema.NullOr(SystemLogCursor),
}).annotate({
  identifier: "SystemLogsResponse",
  description: "Newest first. Pass `nextCursor` as `before` for older entries.",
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
    "`running` installs/checks candidate; `rolling_back` restores previous. Ends in `done` or `rolled_back`. Check `inProgress` and `needsRecovery`.",
});
export type SystemUpdateStage = typeof SystemUpdateStage.Type;

const SystemUpdateKind = Schema.Literals(["update", "restart"]).annotate({
  identifier: "SystemUpdateKind",
  description:
    "`update` upgrades release; `restart` recreates same release to apply pending settings.",
});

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
  description: "Latest checked release with digest-pinned images.",
});
export type SystemRelease = typeof SystemRelease.Type;

export const HostCommands = Schema.Struct({
  resume: Schema.String.annotate({ description: "Resumes an interrupted update or restart." }),
  updaterLog: Schema.String.annotate({ description: "Prints last updater log." }),
}).annotate({
  identifier: "HostCommands",
  description: "Commands to run as root on the host (work while node is down).",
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
    "`available` is `null` until checked since boot. `hostCommands` is `null` without an `install.sh` install.",
});
export type SystemUpdateStatus = typeof SystemUpdateStatus.Type;

export const SystemUpdateStart = Schema.Struct({
  allocoImage: Schema.optionalKey(
    Schema.NonEmptyString.annotate({
      description:
        "Optional digest-pinned image to confirm; returns `update_unavailable` if the checked release changed.",
    }),
  ),
}).annotate({
  identifier: "SystemUpdateStart",
});
export type SystemUpdateStart = typeof SystemUpdateStart.Type;

export const SystemUpdateStarted = Schema.Struct({
  updateId: Schema.String,
  targetVersion: Schema.String,
  containerId: Schema.String,
}).annotate({
  identifier: "SystemUpdateStarted",
  description:
    "Detached updater stops the node, starts the new release, and rolls back if readiness fails.",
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
    description: "Minimum log severity for node log and OTLP. `none` disables logging.",
  })
  .pipe(listingChoices);
export type NodeLogLevel = typeof NodeLogLevel.Type;

export const NodeRestartSetting = Schema.Literals([
  "otlpEndpoint",
  "otlpHeaders",
  "gatewayCpuMillis",
  "gatewayMemoryMib",
]).annotate({ identifier: "NodeRestartSetting" });

const KeepSystemBackups = bounded(
  NODE_SETTINGS_BOUNDS.keepSystemBackups.minimum,
  NODE_SETTINGS_BOUNDS.keepSystemBackups.maximum,
).annotate({
  description:
    "Scheduled `alloco.db` backups to retain (pruned on next run). Manual backups stay until deleted. Off-site keeps this many scheduled and manual copies. Applies immediately.",
});
const GatewayCpuMillis = bounded(
  NODE_SETTINGS_BOUNDS.gatewayCpuMillis.minimum,
  NODE_SETTINGS_BOUNDS.gatewayCpuMillis.maximum,
).annotate({
  description:
    "Gateway CPU limit in millicores. Applies on node restart (briefly interrupts traffic).",
});
const GatewayMemoryMib = bounded(
  NODE_SETTINGS_BOUNDS.gatewayMemoryMib.minimum,
  NODE_SETTINGS_BOUNDS.gatewayMemoryMib.maximum,
).annotate({
  description: "Gateway memory limit in MiB. Applies on node restart (briefly interrupts traffic).",
});

export const NodeRestart = Schema.Struct({
  supported: Schema.Boolean,
  unsupportedReason: Schema.NullOr(Schema.String),
}).annotate({
  identifier: "NodeRestart",
  description: "Whether API self-restart is supported (needs `install.sh` with `launch.json`).",
});
export type NodeRestart = typeof NodeRestart.Type;

export const CrowdSec = Schema.Struct({
  url: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(NODE_SETTINGS_BOUNDS.crowdsecUrl.maxLength),
  ).annotate({
    description:
      "`http(s)://` origin of CrowdSec's Local API without a path, as the node's host reaches it.",
  }),
  guardPanel: Schema.Boolean.annotate({
    description:
      "Whether bans also apply to the panel's domain, where a wrong one locks its admin out.",
  }),
  appsecUrl: Schema.NullOr(
    Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(NODE_SETTINGS_BOUNDS.crowdsecUrl.maxLength),
    ),
  ).annotate({
    description:
      "`http(s)://` origin of CrowdSec's AppSec, which inspects each request to every domain but the panel's, or `null` when off. Requests pass while it is down.",
  }),
}).annotate({ identifier: "CrowdSec" });
export type CrowdSec = typeof CrowdSec.Type;

export const CrowdSecUpdate = Schema.Struct({
  url: CrowdSec.fields.url,
  guardPanel: Schema.optionalKey(CrowdSec.fields.guardPanel),
  appsecUrl: Schema.optionalKey(CrowdSec.fields.appsecUrl),
  key: Schema.optionalKey(
    Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(NODE_SETTINGS_BOUNDS.crowdsecKey.maxLength),
    ).annotate({
      description:
        "Bouncer key from `cscli bouncers add alloco`. Write-only, encrypted at rest. Required on setup; omit to keep.",
    }),
  ),
}).annotate({ identifier: "CrowdSecUpdate" });
export type CrowdSecUpdate = typeof CrowdSecUpdate.Type;

export const NodeSettings = Schema.Struct({
  logLevel: NodeLogLevel.annotate({
    description: "Applies immediately.",
  }),
  keepSystemBackups: KeepSystemBackups,
  systemBackupS3: Schema.NullOr(SystemBackupS3).annotate({
    description:
      "Off-site `alloco.db` destination, or `null` for local only. Secret key is never returned. Applies immediately.",
  }),
  crowdsec: Schema.NullOr(CrowdSec).annotate({
    description:
      "CrowdSec whose bans the gateway enforces, or `null` when off. The key is never returned. Applies immediately.",
  }),
  nodeName: Schema.NullOr(Schema.String).annotate({
    description:
      "Custom display name, or `null` for `hostName`. Applies immediately (telemetry `host.name` updates on restart).",
  }),
  hostName: Schema.String.annotate({
    description: "Default `nodeName`.",
  }),
  otlpEndpoint: Schema.NullOr(Schema.String).annotate({
    description:
      "Base OTLP/HTTP URL (`/v1/{traces,metrics,logs}` appended), or `null` to disable. Applies on restart.",
  }),
  hasOtlpHeaders: Schema.Boolean.annotate({
    description: "True when OTLP headers are stored (write-only). Applies on restart.",
  }),
  gatewayCpuMillis: GatewayCpuMillis,
  gatewayMemoryMib: GatewayMemoryMib,
  pendingRestart: Schema.Array(NodeRestartSetting).annotate({
    description: "Saved settings waiting for `POST /v1/system/restart`.",
  }),
  restart: NodeRestart,
  host: Schema.NullOr(
    Schema.Struct({
      cpuMillis: Schema.Int.annotate({ description: "Host CPU capacity in millicores." }),
      memoryMib: Schema.Int.annotate({ description: "Host memory capacity in MiB." }),
    }),
  ).annotate({
    description: "Host capacity (upper bound for gateway limits), or `null` if unavailable.",
  }),
  revision: Revision,
}).annotate({
  identifier: "NodeSettings",
});
export type NodeSettings = typeof NodeSettings.Type;

export const NodeSettingsUpdate = Schema.Struct({
  revision: Revision,
  logLevel: Schema.optionalKey(NodeLogLevel),
  keepSystemBackups: Schema.optionalKey(KeepSystemBackups),
  systemBackupS3: Schema.optionalKey(
    Schema.NullOr(SystemBackupS3Update).annotate({
      description: "Replaces off-site destination. `null` stops uploading (existing copies stay).",
    }),
  ),
  crowdsec: Schema.optionalKey(
    Schema.NullOr(CrowdSecUpdate).annotate({
      description: "Refuses the visitors that this CrowdSec bans. `null` turns it off.",
    }),
  ),
  nodeName: Schema.optionalKey(
    Schema.NullOr(Schema.String).annotate({
      description: `Up to ${NODE_SETTINGS_BOUNDS.nodeName.maxLength} chars, or \`null\` for host name.`,
    }),
  ),
  otlpEndpoint: Schema.optionalKey(
    Schema.NullOr(Schema.String).annotate({
      description:
        "`http://` or `https://` URL without credentials (use `otlpHeaders`), or `null` to disable.",
    }),
  ),
  otlpHeaders: Schema.optionalKey(
    Schema.NullOr(Schema.String).annotate({
      description:
        "Comma-separated `Key=Value` headers (write-only, encrypted at rest). `null` clears; omit to keep.",
    }),
  ),
  gatewayCpuMillis: Schema.optionalKey(GatewayCpuMillis),
  gatewayMemoryMib: Schema.optionalKey(GatewayMemoryMib),
}).annotate({
  identifier: "NodeSettingsUpdate",
});
export type NodeSettingsUpdate = typeof NodeSettingsUpdate.Type;

export const SystemRestartStarted = Schema.Struct({
  restartId: Schema.String,
  containerId: Schema.String,
}).annotate({
  identifier: "SystemRestartStarted",
  description:
    'Detached updater recreates the node from `launch.json` and rolls back on failure. Poll `GET /v1/system/update` (`record.kind === "restart"`).',
});
export type SystemRestartStarted = typeof SystemRestartStarted.Type;
