/** Shared contract-shaped JSON fixtures for MCP handler tests. */
export const ORIGIN = "http://127.0.0.1:4180";
export const AT = "2026-11-23T10:00:00.000Z";
export const UNLIMITED = { cpuMillis: null, memoryMiB: null, diskMiB: null };

export const IDS = {
  org: "org_01m83gn9e8ef7bz15dxksj99sv",
  project: "prj_01m83gn9e8ef7bz15dxksj99sv",
  unit: "unt_01m83gn9e8ef7bz15dxksj99sv",
  build: "bld_01m83gn9e8ef7bz15dxksj99sv",
  operation: "op_01m83gn9e8ef7bz15dxksj99sv",
  token: "tok_01m83gn9e8ef7bz15dxksj99sv",
  alert: "alr_01m83gn9e8ef7bz15dxksj99sv",
  volume: "vol_01m83gn9e8ef7bz15dxksj99sv",
  port: "prt_01m83gn9e8ef7bz15dxksj99sv",
  domain: "dom_01m83gn9e8ef7bz15dxksj99sv",
  integration: "int_01m83gn9e8ef7bz15dxksj99sv",
  backup: "bak_01m83gn9e8ef7bz15dxksj99sv",
  run: "run_01m83gn9e8ef7bz15dxksj99sv",
  recipe: "rcp_01m83gn9e8ef7bz15dxksj99sv",
  revision: "rcv_01m83gn9e8ef7bz15dxksj99sv",
  managedFile: "mfl_01m83gn9e8ef7bz15dxksj99sv",
  otherManagedFile: "mfl_01m83gn9e8ef7bz15dxksj99sw",
};

export const REPOSITORY = "https://github.com/acme/app";
export const SOURCE = { repository: REPOSITORY, ref: "main" };

export const BUILT = {
  id: IDS.build,
  projectId: IDS.project,
  repository: REPOSITORY,
  ref: "main",
  context: ".",
  dockerfile: "Dockerfile",
  integrationId: null,
  args: {},
  commit: "a".repeat(40),
  imageId: `sha256:${"b".repeat(64)}`,
  imageBytes: 2048,
  imageAvailable: true,
  state: "succeeded",
  error: null,
  operationId: IDS.operation,
  actor: "system",
  createdAt: AT,
  finishedAt: "2026-11-23T10:05:00.000Z",
};

export const BUILD_SETTINGS = {
  cpuMillis: 2000,
  memoryBytes: 4_294_967_296,
  diskBytes: 21_474_836_480,
  timeoutMinutes: 30,
  revision: 1,
};

export const START_SETTINGS = { maxConcurrentStarts: 4, readyTimeoutSeconds: 300, revision: 2 };

interface UnitWire {
  readonly id: string;
  readonly projectId: string;
  readonly name: string;
  readonly kind: string;
  readonly recipeId: null;
  readonly bridgeIp: string;
  readonly limits: {
    readonly cpuMillis: number;
    readonly memoryMiB: number;
    readonly pidsLimit: number;
  };
  readonly wantedState: string;
  readonly observedState: string | null;
  readonly runtime: {
    readonly cause: string | null;
    readonly runId: string | null;
    readonly startedAt: string | null;
    readonly observedAt: string | null;
    readonly ready: boolean;
    readonly readyAt: string | null;
    readonly readyLate: boolean;
    readonly readinessProbe: null;
    readonly deployId: string | null;
  };
  readonly setup: null;
  readonly config: {
    readonly process: null;
    readonly pinnedRecipeRevisionId: null;
    readonly mounts: ReadonlyArray<never>;
    readonly pendingRestart: boolean;
    readonly pendingRestartReasons: ReadonlyArray<string>;
    readonly restartNotes: ReadonlyArray<never>;
  } | null;
  readonly startsAfter: ReadonlyArray<string>;
  readonly revision: number;
  readonly createdAt: string;
}

export const UNIT_WIRE: UnitWire = {
  id: IDS.unit,
  projectId: IDS.project,
  name: "web",
  kind: "app",
  recipeId: null,
  bridgeIp: "10.80.0.2",
  limits: { cpuMillis: 1000, memoryMiB: 1024, pidsLimit: 512 },
  wantedState: "stopped",
  observedState: null,
  runtime: {
    cause: null,
    runId: null,
    startedAt: null,
    observedAt: null,
    ready: false,
    readyAt: null,
    readyLate: false,
    readinessProbe: null,
    deployId: null,
  },
  setup: null,
  config: null,
  startsAfter: [],
  revision: 4,
  createdAt: AT,
};

export const PAPER_WAITING = {
  ...UNIT_WIRE,
  name: "paper",
  kind: "game",
  wantedState: "running",
  observedState: "running",
  runtime: { ...UNIT_WIRE.runtime, ready: true },
  createdAt: "2026-12-06T12:00:00.000Z",
  config: {
    process: null,
    pinnedRecipeRevisionId: null,
    mounts: [] satisfies ReadonlyArray<never>,
    pendingRestart: true,
    pendingRestartReasons: ["variables"] satisfies ReadonlyArray<string>,
    restartNotes: [] satisfies ReadonlyArray<never>,
  },
};

export const alertJson = (overrides: Readonly<Record<string, unknown>> = {}) => ({
  id: IDS.alert,
  kind: "crash_loop_halted",
  severity: "critical",
  scope: `unit:${IDS.unit}`,
  subject: `unit:${IDS.unit}`,
  summary: "web crashed 5 times and was halted",
  detail: { crashes: 5 },
  occurrences: 1,
  raisedAt: AT,
  lastRaisedAt: AT,
  acknowledgedAt: null,
  acknowledgedBy: null,
  resolvedAt: null,
  ...overrides,
});

export const nodeSettingsJson = (overrides: Readonly<Record<string, unknown>> = {}) => ({
  logLevel: "info",
  keepSystemBackups: 7,
  systemBackupS3: null,
  nodeName: null,
  hostName: "host-1",
  otlpEndpoint: null,
  hasOtlpHeaders: false,
  gatewayCpuMillis: 2000,
  gatewayMemoryMib: 1024,
  pendingRestart: [],
  restart: { supported: true, unsupportedReason: null },
  host: null,
  revision: 2,
  ...overrides,
});

export const domainJson = (
  checks: ReadonlyArray<unknown>,
  overrides: Readonly<Record<string, unknown>> = {},
) => ({
  id: IDS.domain,
  unitId: IDS.unit,
  portId: IDS.port,
  hostname: "play.example.com",
  kind: "http",
  acmeState: "waiting_for_dns",
  dnsIntegrationId: null,
  originLock: true,
  provisionDns: false,
  proxied: false,
  dns: null,
  routeRevision: 1,
  primary: true,
  redirect: null,
  routes: [],
  verification: {
    name: "_alloco-verify.play.example.com",
    value: "token-1",
    verifiedAt: null,
    method: null,
    zone: null,
    by: null,
    zoneRecord: { name: "_alloco-verify.example.com", value: "zone-1" },
  },
  certificate: { state: "pending", reason: null, notAfter: null, issuer: null, checkedAt: null },
  dnsWarning: null,
  lastCheck: {
    checkedAt: AT,
    summary: "play.example.com still points at 198.51.100.4.",
    checks,
    warnings: [{ code: "origin_lock_unproxied", source: "dns", detail: "Proxy the record." }],
  },
  createdAt: AT,
  updatedAt: AT,
  ...overrides,
});
