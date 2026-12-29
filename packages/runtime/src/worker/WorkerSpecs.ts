import { type Ids, Ownership } from "@alloco/contract";
import type * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";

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
import { WorkerFailed, WorkerInvalidSpec } from "./WorkerErrors.ts";

export type WorkerKind =
  | "hand-over"
  | "seed"
  | "permissions"
  | "install-step"
  | "file-helper"
  | "backup-copy"
  | "backup-pack"
  | "restore-check"
  | "restore"
  | "resolve-user"
  | "restore-shared"
  | "git-fetch"
  | "buildkit";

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

/** An archive's worker keeps about 250 bytes in memory for each path. */
export const ARCHIVE_LIMITS: WorkerLimits = {
  cpuMillis: 1000,
  memoryBytes: 1024 * MiB,
  pidsLimit: 64,
};

/**
 * What writes a backup's archive: two CPUs, for the tar and zstd's threads. A copy's writers wait
 * on it frozen and use none of theirs meanwhile; packing a snapshot is most of a backup's time.
 */
const COPY_LIMITS: WorkerLimits = { ...ARCHIVE_LIMITS, cpuMillis: 2000 };

const MINUTE_MS = 60_000;

const FILE_HELPER_MS = 10 * MINUTE_MS;
// Budget archive deadlines at a 2 MiB/s floor to cover single-core xz/bzip2 throughput.
const ARCHIVE_BYTES_PER_MS = (2 * MiB) / 1000;
const MAX_ARCHIVE_MS = 360 * MINUTE_MS;

export const archiveDeadlineMs = (bytes: number): number =>
  Math.min(MAX_ARCHIVE_MS, FILE_HELPER_MS + Math.ceil(Math.max(0, bytes) / ARCHIVE_BYTES_PER_MS));

interface KindDefaults {
  readonly engineKind: Extract<Kind, "installer" | "helper" | "builder">;
  readonly network: IsolatedNetworkAttachment["mode"];
  readonly root: boolean;
  readonly capabilities: ReadonlyArray<string>;
  readonly deadlineMs: number;
  /** Unless the request sets its own. */
  readonly limits: WorkerLimits;
}

const HELPER = {
  engineKind: "helper",
  network: "none",
  root: false,
  capabilities: [],
  deadlineMs: 30 * MINUTE_MS,
  limits: SMALL_LIMITS,
} as const;
const ARCHIVER = { ...HELPER, deadlineMs: MAX_ARCHIVE_MS, limits: ARCHIVE_LIMITS } as const;
const BUILDER = { ...HELPER, engineKind: "builder", network: "bridge" } as const;

/** No kind gets `FOWNER`, and only those that must read or hand over others' files run as root. */
export const KIND_DEFAULTS: { readonly [K in WorkerKind]: KindDefaults } = {
  "hand-over": {
    ...HELPER,
    root: true,
    capabilities: ["CHOWN", "DAC_READ_SEARCH"],
    deadlineMs: 10 * MINUTE_MS,
  },
  seed: {
    ...HELPER,
    root: true,
    capabilities: ["CHOWN", "DAC_OVERRIDE"],
    limits: ARCHIVE_LIMITS,
  },
  permissions: HELPER,
  "install-step": { ...HELPER, engineKind: "installer", network: "bridge" },
  "file-helper": { ...HELPER, deadlineMs: FILE_HELPER_MS },
  "backup-copy": {
    ...ARCHIVER,
    root: true,
    capabilities: ["DAC_READ_SEARCH"],
    limits: COPY_LIMITS,
  },
  "backup-pack": { ...ARCHIVER, root: true, limits: COPY_LIMITS },
  "restore-check": ARCHIVER,
  restore: ARCHIVER,
  "resolve-user": { ...HELPER, root: true, deadlineMs: MINUTE_MS },
  "restore-shared": { ...ARCHIVER, root: true, capabilities: ["CHOWN", "DAC_OVERRIDE"] },
  "git-fetch": { ...BUILDER, deadlineMs: 10 * MINUTE_MS },
  /** `newuidmap` and `newgidmap` need `SETUID` and `SETGID` to map subordinate IDs. */
  buildkit: { ...BUILDER, capabilities: ["SETUID", "SETGID"] },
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

const limitsOf = ({ kind, limits, lender }: WorkerRequest): WorkerLimits => {
  const own =
    limits ?? (kind === "install-step" ? lender : undefined) ?? KIND_DEFAULTS[kind].limits;
  if (lender === undefined) return own;
  return {
    cpuMillis: Math.min(own.cpuMillis, lender.cpuMillis),
    memoryBytes: Math.min(own.memoryBytes, lender.memoryBytes),
    pidsLimit: Math.min(own.pidsLimit, lender.pidsLimit),
  };
};

export const deadlineMsOf = (request: WorkerRequest): number =>
  request.deadlineMs ?? KIND_DEFAULTS[request.kind].deadlineMs;

export const stepLabels = (operationId: Ids.OperationId, stepIdx: number): Labels => ({
  [Label.operation]: operationId,
  [Label.step]: String(stepIdx),
});

const CONTAINER_ROOT = { uid: Ownership.containerUid(0), gid: Ownership.containerGid(0) };

/** Why a request asks for what its kind never gets. */
const refusalOf = (request: WorkerRequest): string | undefined => {
  const { kind, mounts, user, network, userNamespaces } = request;
  const defaults = KIND_DEFAULTS[kind];
  const mode = network?.mode ?? "none";
  if (mounts.length === 0) return "mounts nothing to work on";
  if (mode !== defaults.network) return `runs with network ${defaults.network}, not ${mode}`;
  if (userNamespaces === true && kind !== "buildkit") return "nests no user namespaces";
  if (defaults.root) return (user?.uid ?? 0) === 0 ? undefined : "runs only as root";
  if (user === undefined) return "needs the volume owner's uid";
  return user.uid === 0 ? "never runs as root" : undefined;
};

export const buildWorkerCreateSpec = (
  request: WorkerRequest,
  installation: string,
): Result.Result<ContainerCreateSpec<KindDefaults["engineKind"]>, WorkerInvalidSpec> => {
  const { kind, operationId, stepIdx } = request;
  const reason = refusalOf(request);
  if (reason !== undefined) return Result.fail(WorkerInvalidSpec.make({ kind, reason }));
  const { engineKind, capabilities } = KIND_DEFAULTS[kind];
  const base = {
    name: objectName(installation, operationId, String(stepIdx)),
    labels: {
      ...stepLabels(operationId, stepIdx),
      ...(request.unit === undefined ? {} : { [Label.unit]: request.unit }),
      ...(request.volume === undefined ? {} : { [Label.volume]: request.volume }),
    },
    image: request.image,
    readOnlyRootfs: true,
    user: request.user ?? CONTAINER_ROOT,
    capAdd: capabilities,
    cmd: request.command,
    resources: limitsOf(request),
    mounts: request.mounts,
    network: request.network ?? { mode: "none" as const },
    ...(request.tmpfs === undefined ? {} : { tmpfs: request.tmpfs }),
    ...(request.groupAdd === undefined ? {} : { groupAdd: request.groupAdd }),
    ...(request.entrypoint === undefined ? {} : { entrypoint: request.entrypoint }),
    ...(request.workingDir === undefined ? {} : { workingDir: request.workingDir }),
    ...(request.env === undefined ? {} : { env: request.env }),
    ...(request.alsoSecret === undefined ? {} : { alsoSecret: request.alsoSecret }),
  };
  if (engineKind !== "builder") return Result.succeed({ ...base, kind: engineKind });
  return Result.succeed({
    ...base,
    kind: engineKind,
    ...(request.userNamespaces === true ? { userNamespaces: true } : {}),
  });
};

const DISK_CAP =
  /ENOSPC|EDQUOT|No space left on device|Disk quota exceeded|Wrote only \d+ of \d+ bytes/iu;

/** A contained worker says itself whether its disk was full. Others are judged by their output. */
export const classifyFailure = (exitCode: number, logs: MaskedText) => {
  if (exitCode === 0) return undefined;
  const said = resultOf(logs);
  const line = logs.split("\n").find((candidate) => DISK_CAP.test(candidate));
  const detail =
    said === undefined
      ? line?.trim()
      : said.status === "disk_full"
        ? (said.detail ?? "disk full")
        : undefined;
  return WorkerFailed.make({
    exitCode,
    logs,
    ...(detail === undefined ? {} : { diskFull: detail }),
  });
};
