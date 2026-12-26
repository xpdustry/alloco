import { type Ids, Ownership } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Str from "effect/String";

import type {
  ContainerCreateSpec,
  EnvValue,
  IsolatedNetworkAttachment,
  Mount,
  TmpfsMount,
} from "#engine/EngineTypes.ts";
import { type Kind, Label, type Labels, objectName } from "#engine/Labels.ts";
import type { MaskedText } from "#engine/Masking.ts";

import { resultOf } from "./AllocoWorker.ts";
import { WorkerDiskCapReached, WorkerFailed, WorkerInvalidSpec } from "./WorkerErrors.ts";

export const WORKER_KINDS = [
  "hand-over",
  "seed",
  "permissions",
  "install-step",
  "file-helper",
  "backup-copy",
  "backup-pack",
  "restore-check",
  "restore",
  "resolve-user",
  "restore-shared",
  "git-fetch",
  "buildkit",
] as const;

export type WorkerKind = (typeof WORKER_KINDS)[number];

export interface WorkerLimits {
  readonly cpuMillis: number;
  readonly memoryBytes: number;
  readonly pidsLimit: number;
}

const MiB = 1024 * 1024;

export const SMALL_LIMITS: WorkerLimits = {
  cpuMillis: 500,
  memoryBytes: 256 * MiB,
  pidsLimit: 512,
};

const MINUTE_MS = 60_000;

const FILE_HELPER_MS = 10 * MINUTE_MS;
// Budget archive deadlines at a 2 MiB/s floor to cover single-core xz/bzip2 throughput.
const ARCHIVE_BYTES_PER_MS = (2 * MiB) / 1000;
const MAX_ARCHIVE_MS = 360 * MINUTE_MS;

/** Computes an archive job deadline (`FILE_HELPER_MS` + bytes at 2 MiB/s, capped at `MAX_ARCHIVE_MS`). */
export const archiveDeadlineMs = (bytes: number): number =>
  Math.min(MAX_ARCHIVE_MS, FILE_HELPER_MS + Math.ceil(Math.max(0, bytes) / ARCHIVE_BYTES_PER_MS));

interface KindDefaultsBase {
  readonly engineKind: Extract<Kind, "installer" | "helper" | "builder">;
  readonly network: IsolatedNetworkAttachment["mode"];
  readonly capabilities: ReadonlyArray<string>;
  readonly deadlineMs: number;
}

type KindDefaults = KindDefaultsBase &
  ({ readonly root: true; readonly rootReason: string } | { readonly root: false });

const helper = (deadlineMs: number, capabilities: ReadonlyArray<string> = []): KindDefaults => ({
  engineKind: "helper",
  network: "none",
  capabilities,
  root: false,
  deadlineMs,
});

const rootHelper = (
  deadlineMs: number,
  rootReason: string,
  capabilities: ReadonlyArray<string> = [],
): KindDefaults => ({
  engineKind: "helper",
  network: "none",
  capabilities,
  root: true,
  rootReason,
  deadlineMs,
});

const builder = (deadlineMs: number, capabilities: ReadonlyArray<string> = []): KindDefaults => ({
  engineKind: "builder",
  network: "bridge",
  capabilities,
  root: false,
  deadlineMs,
});

/** Never grants `FOWNER`; uses minimal capabilities (`CHOWN`, `DAC_READ_SEARCH`, `DAC_OVERRIDE`) per kind. */
export const KIND_DEFAULTS: { readonly [K in WorkerKind]: KindDefaults } = {
  "hand-over": rootHelper(10 * MINUTE_MS, "runs as root to hand the volume over", [
    "CHOWN",
    "DAC_READ_SEARCH",
  ]),
  seed: rootHelper(30 * MINUTE_MS, "runs as root to copy an image's files", [
    "CHOWN",
    "DAC_OVERRIDE",
  ]),
  permissions: helper(30 * MINUTE_MS),
  "install-step": {
    engineKind: "installer",
    network: "bridge",
    capabilities: [],
    root: false,
    deadlineMs: 30 * MINUTE_MS,
  },
  "file-helper": helper(FILE_HELPER_MS),
  "backup-copy": rootHelper(360 * MINUTE_MS, "runs as root to read the whole volume", [
    "DAC_READ_SEARCH",
  ]),
  "backup-pack": rootHelper(
    360 * MINUTE_MS,
    "runs as root to read the snapshot its backup-copy took",
  ),
  "restore-check": helper(360 * MINUTE_MS),
  restore: helper(360 * MINUTE_MS),
  "resolve-user": rootHelper(MINUTE_MS, "runs as root to read an image's user database"),
  "restore-shared": rootHelper(360 * MINUTE_MS, "runs as root to restore a shared volume", [
    "CHOWN",
    "DAC_OVERRIDE",
  ]),
  "git-fetch": builder(10 * MINUTE_MS),
  /** Rootless BuildKit; `newuidmap`/`newgidmap` require `SETUID` and `SETGID` to map subordinate IDs. */
  buildkit: builder(30 * MINUTE_MS, ["SETUID", "SETGID"]),
};

export interface WorkerRequest {
  readonly operationId: Ids.OperationId;
  readonly stepIdx: number;
  readonly kind: WorkerKind;
  readonly image: string;
  readonly command: ReadonlyArray<string>;
  readonly entrypoint?: ReadonlyArray<string> | undefined;
  readonly env?: Readonly<Record<string, EnvValue>> | undefined;
  /** Secrets besides those in `env` that its output must not show. */
  readonly alsoSecret?: ReadonlyArray<Redacted.Redacted<string>> | undefined;
  readonly workingDir?: string | undefined;
  readonly user?:
    | { readonly uid: Ownership.ContainerUid; readonly gid: Ownership.ContainerGid }
    | undefined;
  readonly groupAdd?: ReadonlyArray<number> | undefined;
  readonly mounts: ReadonlyArray<Mount>;
  readonly tmpfs?: ReadonlyArray<TmpfsMount> | undefined;
  readonly userNamespaces?: boolean | undefined;
  readonly network?: IsolatedNetworkAttachment | undefined;
  readonly limits?: WorkerLimits | undefined;
  /** Optional upper-bound limits from the owning unit used to clamp worker limits. */
  readonly lender?: WorkerLimits | undefined;
  readonly deadlineMs?: number | undefined;
  readonly unit?: Ids.UnitId | undefined;
  readonly volume?: Ids.VolumeId | undefined;
}

const isPositiveInt = (value: number) => Number.isSafeInteger(value) && value >= 1;

const validLimits = (limits: WorkerLimits) =>
  isPositiveInt(limits.cpuMillis) &&
  isPositiveInt(limits.memoryBytes) &&
  isPositiveInt(limits.pidsLimit);

export const clampLimits = (requested: WorkerLimits, lender?: WorkerLimits): WorkerLimits =>
  lender === undefined
    ? requested
    : {
        cpuMillis: Math.min(requested.cpuMillis, lender.cpuMillis),
        memoryBytes: Math.min(requested.memoryBytes, lender.memoryBytes),
        pidsLimit: Math.min(requested.pidsLimit, lender.pidsLimit),
      };

const baseLimits = (request: WorkerRequest): WorkerLimits =>
  request.kind === "install-step" && request.lender !== undefined
    ? (request.limits ?? request.lender)
    : (request.limits ?? SMALL_LIMITS);

const limitsOf = (request: WorkerRequest): Result.Result<WorkerLimits, WorkerInvalidSpec> => {
  if (request.limits !== undefined && !validLimits(request.limits)) {
    return invalid(request, "limits must be finite positive integers");
  }
  if (request.lender !== undefined && !validLimits(request.lender)) {
    return invalid(request, "lender limits must be finite positive integers");
  }
  return Result.succeed(clampLimits(baseLimits(request), request.lender));
};

export const deadlineMsOf = (request: WorkerRequest): number =>
  request.deadlineMs ?? KIND_DEFAULTS[request.kind].deadlineMs;

export const stepLabels = (operationId: Ids.OperationId, stepIdx: number): Labels => ({
  [Label.operation]: operationId,
  [Label.step]: String(stepIdx),
});

const invalid = (request: WorkerRequest, reason: string) =>
  Result.fail(WorkerInvalidSpec.make({ kind: request.kind, reason }));

const CONTAINER_ROOT = { uid: Ownership.containerUid(0), gid: Ownership.containerGid(0) };

const userOf = (request: WorkerRequest) => {
  const defaults = KIND_DEFAULTS[request.kind];
  if (defaults.root) {
    return request.user === undefined || request.user.uid === 0
      ? Result.succeed(CONTAINER_ROOT)
      : invalid(request, defaults.rootReason);
  }
  if (request.user === undefined) return invalid(request, "needs the volume owner's uid");
  return request.user.uid === 0
    ? invalid(request, "never runs as root")
    : Result.succeed(request.user);
};

const networkOf = (request: WorkerRequest) => {
  const wanted = KIND_DEFAULTS[request.kind].network;
  const network = request.network ?? { mode: "none" };
  return network.mode === wanted
    ? Result.succeed(network)
    : invalid(request, `runs with network ${wanted}, not ${network.mode}`);
};

const userNamespacesOf = (request: WorkerRequest) =>
  request.userNamespaces !== true || request.kind === "buildkit"
    ? Result.succeed(request.userNamespaces === true)
    : invalid(request, "nests no user namespaces");

const labelsOf = (request: WorkerRequest): Labels => ({
  ...stepLabels(request.operationId, request.stepIdx),
  ...(request.unit === undefined ? {} : { [Label.unit]: request.unit }),
  ...(request.volume === undefined ? {} : { [Label.volume]: request.volume }),
});

export const buildWorkerCreateSpec = (
  request: WorkerRequest,
  installation: string,
): Result.Result<ContainerCreateSpec<KindDefaults["engineKind"]>, WorkerInvalidSpec> => {
  if (request.mounts.length === 0) return invalid(request, "mounts nothing to work on");
  return Result.flatMap(userOf(request), (user) =>
    Result.flatMap(networkOf(request), (network) =>
      Result.flatMap(userNamespacesOf(request), (userNamespaces) =>
        Result.map(limitsOf(request), (limits) => {
          const defaults = KIND_DEFAULTS[request.kind];
          const base = {
            name: objectName(installation, request.operationId, String(request.stepIdx)),
            labels: labelsOf(request),
            image: request.image,
            readOnlyRootfs: true,
            user,
            capAdd: defaults.capabilities,
            cmd: request.command,
            resources: limits,
            mounts: request.mounts,
            network,
            ...(request.tmpfs === undefined ? {} : { tmpfs: request.tmpfs }),
            ...(request.groupAdd === undefined ? {} : { groupAdd: request.groupAdd }),
            ...(request.entrypoint === undefined ? {} : { entrypoint: request.entrypoint }),
            ...(request.workingDir === undefined ? {} : { workingDir: request.workingDir }),
            ...(request.env === undefined ? {} : { env: request.env }),
            ...(request.alsoSecret === undefined ? {} : { alsoSecret: request.alsoSecret }),
          };
          const spec: ContainerCreateSpec<KindDefaults["engineKind"]> =
            defaults.engineKind === "builder"
              ? { ...base, kind: "builder", ...(userNamespaces ? { userNamespaces } : {}) }
              : { ...base, kind: defaults.engineKind };
          return spec;
        }),
      ),
    ),
  );
};

const DISK_CAP =
  /ENOSPC|EDQUOT|No space left on device|Disk quota exceeded|Wrote only \d+ of \d+ bytes/iu;

/** Classifies a non-zero worker exit as `WorkerDiskCapReached` or `WorkerFailed`; trusts the contained worker's result line when present. */
export const classifyFailure = (
  exitCode: number,
  logs: MaskedText,
): WorkerDiskCapReached | WorkerFailed | undefined => {
  if (exitCode === 0) return undefined;
  const said = resultOf(logs);
  if (Option.isSome(said)) {
    return said.value.status === "disk_full"
      ? WorkerDiskCapReached.make({ exitCode, detail: said.value.detail ?? "disk full", logs })
      : WorkerFailed.make({ exitCode, logs });
  }
  const line = Arr.findFirst(Str.split(logs, "\n"), (candidate) => DISK_CAP.test(candidate));
  return line._tag === "Some"
    ? WorkerDiskCapReached.make({ exitCode, detail: Str.trim(line.value), logs })
    : WorkerFailed.make({ exitCode, logs });
};
