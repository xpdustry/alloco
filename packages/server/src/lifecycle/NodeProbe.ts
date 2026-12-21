/**
 * Read-only host and Docker capability probes for Node Health, persisted on the installation row.
 * Caches detected node capabilities (cgroup controllers, quotas, cgroup driver) for starts and metrics.
 */
import { BUILDER_IMAGE, Catalog, Ownership } from "@alloco/contract";
import { Bytes } from "@alloco/contract/pure";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";

import { Authorizer, type RunFailure } from "#access/Authorizer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import { BuildKit, type Probe } from "#builds/BuildKit.ts";
import * as AddressPool from "#catalog/AddressPool.ts";
import * as AppliedContainers from "#catalog/AppliedContainers.ts";
import { unknownBecause } from "#catalog/NodeHealth.ts";
import { Engine } from "#engine/Engine.ts";
import type { EngineError, EngineOffline } from "#engine/Errors.ts";
import { lsmOf } from "#engine/Hardening.ts";
import { type Kind, Label, type Labels, objectName } from "#engine/Labels.ts";
import type { ContainerSummary, EngineInfo, EngineShape } from "#engine/Objects.ts";
import { straysOf } from "#engine/UnitContainer.ts";
import { resourceChanged } from "#events/Drafts.ts";
import { CaddySync, NOT_OURS, type OverlayStatus } from "#gateway/CaddySync.ts";
import { OVERLAY_FILE } from "#gateway/Config.ts";
import * as Identity from "#gateway/Identity.ts";
import { Host } from "#host/Host.ts";
import type { SubordinateRange } from "#host/Proc.ts";
import { QuotaGuard } from "#host/QuotaGuard.ts";
import { hasPublicIpv6, type NodeProbe as HostProbe } from "#host/Results.ts";
import { belowReserve, reserveOf } from "#storage/DiskRoom.ts";
import { DEFAULT_MANAGED_DIR } from "#storage/ManagedFiles.ts";
import { DEFAULT_VOLUMES_DIR } from "#storage/VolumeRows.ts";
import type { CommitFailure } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as Rows from "#store/Rows.ts";
import * as AllocoWorker from "#worker/AllocoWorker.ts";
import { SMALL_LIMITS } from "#worker/Specs.ts";

import { ImageCollector, type ImageSpace, imageSpaceCheck } from "./ImageCollector.ts";
import { findLost, lostVolumesCheck } from "./LostVolumes.ts";
import { lastUpdateCheck, NodeSelf, restartPolicyCheck } from "./NodeContainer.ts";

interface Capabilities {
  readonly cgroup: {
    readonly cpu: boolean;
    readonly memory: boolean;
    readonly pids: boolean;
    readonly io: boolean;
  };
  readonly projectQuotas: boolean;
  readonly cgroupDriver: string;
  /** Resolved by the restart policy check on installed nodes. */
  readonly nodeContainerId: string | undefined;
  readonly ipv6: boolean;
}

type ProbeFailure = EngineOffline | EngineError;

interface Shape {
  /** Runs all probes and persists the health report (called on startup, engine-back, and schedule). */
  readonly runSystem: Effect.Effect<Catalog.NodeHealthReport, ProbeFailure | CommitFailure>;
  /** Marks all stored health verdicts `unknown` when the engine stops answering. */
  readonly engineDown: (at: number) => Effect.Effect<void, CommitFailure>;
  /**
   * Re-runs probes on demand (`Check again` in Node Health). Nothing is probed for a caller who
   * is refused.
   */
  readonly recheck: (
    principal: Principal,
  ) => Effect.Effect<Catalog.NodeHealthReport, RunFailure | ProbeFailure>;
  /** Latest detected capabilities, or `None` before the first probe completes. */
  readonly capabilities: Effect.Effect<Option.Option<Capabilities>>;
}

export class NodeProbe extends Context.Service<NodeProbe, Shape>()("alloco/lifecycle/NodeProbe") {}

type Check = Omit<Catalog.NodeHealthCheck, "ranAt">;

const GiB = 1024 ** 3;
const HEADROOM_SHARE = 0.1;

/** CPUs as people count them: 2.5 for 2500 millicores. */
const coresOf = (millis: number) => String(millis / 1000);

const CGROUP_CONTROLLERS = ["cpu", "memory", "pids"] as const;

const cgroupFound = (version: string, missing: ReadonlyArray<string>) => {
  if (version !== "2") return `cgroup ${version}`;
  return missing.length === 0
    ? "cgroup v2 with cpu, memory and pids"
    : `cgroup v2, missing ${Arr.join(missing, ", ")}`;
};

const cgroupV2 = ({ cgroup }: HostProbe): Check => {
  const missing = Arr.filter(CGROUP_CONTROLLERS, (controller) => !cgroup[controller]);
  const pass = cgroup.version === "2" && missing.length === 0;
  return {
    id: "cgroup-v2",
    status: pass ? "pass" : "degraded",
    title: "cgroup v2 controllers",
    found: cgroupFound(cgroup.version, missing),
    effect: pass
      ? "Every server runs with its CPU, memory and process limits enforced."
      : "Servers needing a missing controller's limit are refused, so none runs unenforced; its graphs are off, and without memory OOM counting is off too.",
    fix: pass
      ? null
      : "Boot with cgroup v2 (systemd.unified_cgroup_hierarchy=1) and delegate cpu, memory and pids.",
  };
};

const cgroupIo = (probe: HostProbe): Check => ({
  id: "cgroup-io",
  status: probe.cgroup.io ? "pass" : "degraded",
  title: "cgroup v2 io controller",
  found: probe.cgroup.io ? "io controller enabled" : "no io controller",
  effect: probe.cgroup.io
    ? "Disk read and write graphs work."
    : "Disk read and write graphs are off.",
  fix: probe.cgroup.io ? null : "Enable the io controller in the root cgroup's subtree_control.",
});

const lsm = (probe: HostProbe, info: EngineInfo): Check => {
  const engine = lsmOf(info.securityOptions);
  const status = engine === "apparmor" ? "pass" : engine === "selinux" ? "report" : "degraded";
  return {
    id: "lsm",
    status,
    title: "Linux security module",
    found: `${probe.lsm.detail}; the engine applies ${engine === "none" ? "no LSM" : engine}`,
    effect:
      status === "pass"
        ? "Containers run confined by AppArmor's docker-default profile."
        : status === "report"
          ? "SELinux default labels apply; alloco has not been qualified on SELinux."
          : "Hardening is reduced: no LSM confines containers.",
    fix: status === "pass" ? null : "Install and enable AppArmor, then restart Docker.",
  };
};

/**
 * The seccomp guard probe's answer: `inconclusive` when no `SECCOMP_GUARD` line could be judged (the
 * container could not run, timed out, or crashed), which keeps the last verdict.
 */
export interface SeccompGuardVerdict {
  readonly outcome: "passed" | "failed" | "inconclusive";
  readonly found: string;
}

/**
 * Expected output line from the contained worker's `probe`: verifies `prefix-eperm` blocks
 * quota-escape ioctls (`FS_IOC_FSSETXATTR`, `FS_IOC_SETFLAGS`, `FS_IOC32_SETFLAGS`) with EPERM (1)
 * while allowing benign ioctls (`FIONREAD`, `FS_IOC_FSGETXATTR`), alongside `/proc/self/status`
 * UID, capabilities, NoNewPrivs, and seccomp mode.
 */
export const SECCOMP_GUARD_OK_LINE =
  "SECCOMP_GUARD fionread=ok fssetxattr=1 setflags=1 setflags32=1 fsgetxattr=ok uid=1000 caps=0000000000000000 nnp=1 seccomp=2";

const PROBE_UID = Ownership.containerUid(1000);
const PROBE_GID = Ownership.containerGid(1000);
const PROBE_TIMEOUT = Duration.seconds(15);
const decoder = new TextDecoder("utf-8");

const seccompGuardFailure = (reason: string): SeccompGuardVerdict => ({
  outcome: "failed",
  found: `seccomp guard probe failed: ${reason}`,
});

const unanswered = (reason: string): SeccompGuardVerdict => ({
  outcome: "inconclusive",
  found: `seccomp guard probe did not answer: ${reason}`,
});

const guardFields = (line: string) => {
  const fields = new Map<string, string>();
  for (const token of Arr.drop(Str.split(Str.trim(line), " "), 1)) {
    const eq = token.indexOf("=");
    if (eq > 0) fields.set(token.slice(0, eq), token.slice(eq + 1));
  }
  return fields;
};

/** Returns why `fields` show the guard failing, or `undefined` if every check held. */
const guardFailure = (fields: ReadonlyMap<string, string>): string | undefined => {
  if (fields.get("fionread") !== "ok") {
    return `positive control FIONREAD did not succeed (${fields.get("fionread") ?? "missing"})`;
  }
  const fsgetxattr = fields.get("fsgetxattr");
  if (fsgetxattr === undefined || fsgetxattr === "1") {
    return `positive control FS_IOC_FSGETXATTR was blocked or missing (${fsgetxattr ?? "missing"})`;
  }
  for (const key of ["fssetxattr", "setflags", "setflags32"] as const) {
    if (fields.get(key) !== "1") {
      return `${key} was not blocked with EPERM (${fields.get(key) ?? "missing"})`;
    }
  }
  const expected = [
    ["uid", "1000", "uid 1000"],
    ["caps", "0000000000000000", "empty CapEff"],
    ["nnp", "1", "NoNewPrivs=1"],
    ["seccomp", "2", "Seccomp=2"],
  ] as const;
  for (const [key, value, wanted] of expected) {
    if (fields.get(key) !== value) return `expected ${wanted}, got ${fields.get(key) ?? "missing"}`;
  }
  return undefined;
};

/** Only a `SECCOMP_GUARD` line showing a check failing fails the guard. */
export const parseSeccompGuardOutput = (exitCode: number, logs: string): SeccompGuardVerdict => {
  const line = Arr.findFirst(Str.split(logs, "\n"), Str.startsWith("SECCOMP_GUARD "));
  if (Option.isNone(line)) {
    return unanswered(
      exitCode === 0
        ? "probe produced no SECCOMP_GUARD result"
        : `probe exited with code ${exitCode} before its SECCOMP_GUARD result`,
    );
  }
  const failure = guardFailure(guardFields(line.value));
  if (failure !== undefined) return seccompGuardFailure(failure);
  if (exitCode !== 0) return unanswered(`probe exited with code ${exitCode}`);
  return {
    outcome: "passed",
    found:
      "seccomp guard probe passed (blocked quota ioctls returned EPERM; positive control allowed; uid/caps/NNP/seccomp verified)",
  };
};

const VERDICT_KEPT = (verdict: Option.Option<boolean>) =>
  Option.match(verdict, {
    onNone: () => "no earlier probe answered",
    onSome: (allowed) => `kept the last verdict: hard quotas ${allowed ? "on" : "off"}`,
  });

export const seccomp = (
  guard: SeccompGuardVerdict,
  verdict: Option.Option<boolean>,
  quotasSupported: boolean,
): Check => {
  const base = { id: "seccomp", title: "Seccomp", found: guard.found };
  if (guard.outcome === "passed") {
    return {
      ...base,
      status: "pass",
      effect: "alloco's seccomp guard applies to every container.",
      fix: null,
    };
  }
  if (guard.outcome === "failed") {
    return {
      ...base,
      status: "degraded",
      effect:
        "The seccomp guard cannot apply: hard project quotas stay off even on a quota filesystem.",
      fix: "Run docker-ce with libseccomp and seccomp enabled.",
    };
  }
  const fix =
    "Check that Docker can create and run containers from alloco's image, then check again.";
  if (!quotasSupported) {
    return {
      ...base,
      status: "degraded",
      found: `${guard.found}; hard quotas are off: the volumes filesystem has no project quotas`,
      effect: "Hard project quotas stay off whatever the probe answers.",
      fix,
    };
  }
  return {
    ...base,
    status: "degraded",
    found: `${guard.found}; ${VERDICT_KEPT(verdict)}`,
    effect: Option.isNone(verdict)
      ? "Preparing a new volume or a Git build's disk fails until the probe answers."
      : "Hard project quotas stay as the last answer left them until the probe answers again.",
    fix,
  };
};

export const projectQuotas = (
  probe: Pick<HostProbe, "projectQuota">,
  allowed: Option.Option<boolean>,
): Check => {
  const active = Option.getOrElse(allowed, () => false);
  const supported = probe.projectQuota.supported;
  const pending = supported && Option.isNone(allowed);
  return {
    id: "project-quotas",
    status: active ? "pass" : "degraded",
    title: "Project quotas",
    found:
      supported && !active
        ? `${probe.projectQuota.detail} (${pending ? "waiting on the seccomp guard" : "disabled: seccomp guard degraded"})`
        : probe.projectQuota.detail,
    effect: active
      ? "Disk limits are enforced by the kernel, Git builds' included."
      : pending
        ? "Preparing a new volume or a Git build's disk fails until the seccomp guard answers."
        : "Disk limits fall back to soft limits: measured usage refuses Start and stops servers found over their cap. Git builds have no disk cap: one can fill the volumes' filesystem.",
    fix: active
      ? null
      : supported
        ? "Fix the degraded Seccomp check so hard project quotas can be enabled safely."
        : "Put the volumes directory on ext4 (-O project,quota, mounted prjquota) or XFS (pquota), kernel 5.14 or later.",
  };
};

const builderCheck = (builder: Probe): Check => ({
  id: "builder",
  status: builder.usable ? "pass" : "degraded",
  title: "Rootless BuildKit",
  found: builder.detail,
  effect: builder.usable
    ? "Git builds can run in rootless BuildKit."
    : "Git builds are switched off.",
  fix: builder.usable
    ? null
    : `Set ALLOCO_BUILDER_IMAGE to a rootless BuildKit image (${BUILDER_IMAGE}), and let unprivileged processes create user namespaces on the host.`,
});

export interface ForeignGateway {
  readonly seen: string;
  readonly container: string | null;
}

/**
 * Ports 80/443 being bound is expected when alloco's own Caddy is serving, unless another
 * installation's gateway is detected on this engine.
 */
export const gatewayPorts = (
  probe: Pick<HostProbe, "portsFree">,
  serving: boolean,
  foreign: ReadonlyArray<ForeignGateway> = [],
): Check => {
  const free = probe.portsFree.http && probe.portsFree.https;
  const taken = Arr.join(
    [...(probe.portsFree.http ? [] : ["80"]), ...(probe.portsFree.https ? [] : ["443"])],
    " and ",
  );
  const [first] = foreign;
  if (first !== undefined) {
    const named = Arr.dedupe(
      Arr.getSomes(Arr.map(foreign, (gateway) => Option.fromNullishOr(gateway.container))),
    );
    return {
      id: "gateway-ports",
      status: "degraded",
      title: "Ports 80 and 443",
      found: `${free ? "80 and 443 are free, but" : `${taken} in use, and`} ${first.seen}`,
      effect:
        "Another gateway may be serving ports 80 and 443. alloco cannot configure or remove it.",
      fix:
        named.length > 0
          ? `This gateway belongs to another installation. If it is no longer needed, remove it: docker rm -f ${Arr.join(named, " ")}`
          : "Stop the other gateway before starting this node's gateway.",
    };
  }
  if (free || serving) {
    return {
      id: "gateway-ports",
      status: "pass",
      title: "Ports 80 and 443",
      found: free ? "80 and 443 are free" : `${taken} held by alloco's gateway, which serves`,
      effect: "The gateway can serve domains.",
      fix: null,
    };
  }
  return {
    id: "gateway-ports",
    status: "degraded",
    title: "Ports 80 and 443",
    found: `${taken} in use, and alloco's gateway is not serving`,
    effect: "The gateway is switched off.",
    fix: "Stop whatever listens on 80 and 443, or start alloco's gateway.",
  };
};

const usernsOf = (info: EngineInfo) => Arr.some(info.securityOptions, Str.includes("name=userns"));

/** Docker's default `userns-remap` user whose `/etc/subuid` range must start at `ALLOCO_USERNS_OFFSET`. */
const REMAP_USER = "dockremap";

const rangeStartsAt = (ranges: ReadonlyArray<SubordinateRange>, offset: number) => {
  const own = Arr.findFirst(ranges, (range) => range.name === REMAP_USER);
  return Option.match(own, {
    onNone: () => Arr.some(ranges, (range) => range.start === offset),
    onSome: (range) => range.start === offset,
  });
};

/** The operator's `gateway-overlay.json`: degraded only when it is the reason it is not served. */
export const gatewayOverlay = (overlay: OverlayStatus): Check => {
  const base = { id: "gateway-overlay", title: "Gateway overlay" };
  switch (overlay.state) {
    case "refused":
      return {
        ...base,
        status: "degraded",
        found: `${OVERLAY_FILE} is not applied: ${overlay.detail ?? "no reason given"}`,
        effect: "None of its handlers (an AppSec bouncer, say) runs on any domain.",
        fix: `Fix or remove ${OVERLAY_FILE} in alloco's data directory (/srv/alloco/data by default). alloco reads the file again within 30 seconds, tries an overlay Caddy refused again every 5 minutes, and does both at once on Sync gateway in Node › Health.`,
      };
    case "applied":
      return {
        ...base,
        status: "pass",
        found: `${OVERLAY_FILE} is applied: ${overlay.detail ?? ""}`,
        effect: "Every domain's route runs its handlers; the panel's never does.",
        fix: null,
      };
    case "pending":
      return {
        ...base,
        status: "pass",
        found: `${OVERLAY_FILE} waits for the gateway to take a config`,
        effect: "The gateway's own check says why it takes none.",
        fix: null,
      };
    case "none":
      return {
        ...base,
        status: "pass",
        found: `No ${OVERLAY_FILE}`,
        effect: "The gateway serves alloco's own config, as it does by default.",
        fix: null,
      };
  }
};

/** Checks that `ALLOCO_USERNS_OFFSET` matches Docker's `userns-remap` range start. */
const usernsRemap = (probe: HostProbe, info: EngineInfo, offset: number): Check => {
  const remaps = usernsOf(info);
  const base = { id: "userns-remap", title: "User namespace remap" };
  if (!remaps && offset === 0) {
    return {
      ...base,
      status: "pass",
      found: "the engine does not remap user ids; alloco shifts none",
      effect: "Files alloco writes for containers have the owners the containers see.",
      fix: null,
    };
  }
  if (!remaps) {
    return {
      ...base,
      status: "degraded",
      found: `the engine does not remap user ids, but alloco shifts them by ${offset}`,
      effect: "Seeds, secrets and restores are owned by ids no container runs as: they fail.",
      fix: "Set ALLOCO_USERNS_OFFSET=0, or enable userns-remap in the daemon and restart it.",
    };
  }
  if (offset === 0) {
    return {
      ...base,
      status: "degraded",
      found: "the engine remaps user ids (userns-remap), but ALLOCO_USERNS_OFFSET is 0",
      effect: "Seeds, secrets and restores are owned by ids no container runs as: they fail.",
      fix: "Set ALLOCO_USERNS_OFFSET to the remap range's first id in /etc/subuid.",
    };
  }
  const matches =
    rangeStartsAt(probe.subordinateIds.uid, offset) &&
    rangeStartsAt(probe.subordinateIds.gid, offset);
  return matches
    ? {
        ...base,
        status: "pass",
        found: `the engine remaps user ids from ${offset}, as /etc/subuid and /etc/subgid say`,
        effect: "Files alloco writes for containers have the owners the containers see.",
        fix: null,
      }
    : {
        ...base,
        status: "degraded",
        found: `alloco shifts ids by ${offset}, which no remap range in /etc/subuid and /etc/subgid starts`,
        effect: "Seeds, secrets and restores are owned by ids no container runs as: they fail.",
        fix: `Set ALLOCO_USERNS_OFFSET to the ${REMAP_USER} range's first id in /etc/subuid and /etc/subgid; install.sh --reconfigure lets the node read this host's copies.`,
      };
};

/**
 * Checks that the address pool shares no address with a host route other than alloco's own project
 * bridges: other Docker bridges, VPNs and LANs all have one.
 */
const addressPool = (
  pool: AddressPool.Pool,
  routes: HostProbe["routes"],
  projectSubnets: ReadonlyArray<string>,
): Check => {
  const cidr = AddressPool.format(pool);
  const own = new Set(projectSubnets);
  const clashing = Arr.filter(
    routes,
    (route) =>
      !Str.endsWith("/0")(route.destination) &&
      !own.has(route.destination) &&
      AddressPool.overlaps(cidr, route.destination),
  );
  const base = { id: "address-pool", title: "Address pool" };
  if (clashing.length === 0) {
    return {
      ...base,
      status: "pass",
      found: `${cidr}, which no other network on this host uses`,
      effect: "Project networks come from the pool without hiding anything the host reaches.",
      fix: null,
    };
  }
  return {
    ...base,
    status: "degraded",
    found: `${cidr} overlaps ${Arr.join(
      Arr.map(clashing, (route) => `${route.destination} on ${route.device}`),
      ", ",
    )}`,
    effect:
      "A project whose subnet falls in the overlap cannot reach those addresses, and Docker refuses its network if another bridge holds them.",
    fix: "Set ALLOCO_ADDRESS_POOL (install.sh --reconfigure --address-pool) to a private /16 nothing on this host uses; existing projects keep their subnets.",
  };
};

const cgroupDriver = (info: EngineInfo): Check => {
  const systemd = info.cgroupDriver === "systemd";
  return {
    id: "cgroup-driver",
    status: "pass",
    title: "Docker cgroup driver",
    found: info.cgroupDriver === "" ? "not reported" : info.cgroupDriver,
    effect: systemd
      ? "systemd manages container cgroups; should a daemon-reload re-enable swap, alloco zeroes it again on the next sample."
      : "Memory limits stay as alloco set them.",
    fix: null,
  };
};

const loggingDriver = (info: EngineInfo): Check => {
  const bounded = info.loggingDriver === "json-file" || info.loggingDriver === "local";
  return {
    id: "logging-driver",
    status: bounded ? "pass" : "report",
    title: "Engine logs",
    found: info.loggingDriver,
    effect: bounded
      ? "alloco bounds the logs of its own containers."
      : "Containers alloco did not create may log without bound.",
    fix: bounded ? null : "Use json-file with max-size and max-file as the daemon default.",
  };
};

const MANAGED = { id: "managed-files-memory", title: "Managed files in memory" } as const;

/** Whether the files rendered outside volumes, a server's secrets in them, stay off every disk. */
export const managedFiles = (
  directory: string,
  inMemory: Result.Result<boolean, { readonly message: string }>,
): Check => {
  if (Result.isFailure(inMemory)) {
    return {
      ...MANAGED,
      status: "report",
      found: `${directory} could not be read: ${inMemory.failure.message}`,
      effect: "Where managed files outside volumes are kept could not be checked.",
      fix: "Check that the node binds this directory.",
    };
  }
  return inMemory.success
    ? {
        ...MANAGED,
        status: "pass",
        found: `${directory} is in memory`,
        effect: "The node renders managed files outside volumes on a memory-backed filesystem.",
        fix: null,
      }
    : {
        ...MANAGED,
        status: "degraded",
        found: `${directory} is on a disk`,
        effect: "Servers cannot start if a managed file outside a volume contains a secret.",
        fix: "Use a tmpfs mount for the managed directory on the host. Recreate the node container after changing its mounts.",
      };
};

export const storageHeadroom = (probe: Pick<HostProbe, "storageHeadroom">): Check => {
  const { availableBytes, totalBytes } = probe.storageHeadroom;
  const low = belowReserve(probe.storageHeadroom);
  const roomy = !low && totalBytes > 0 && availableBytes >= totalBytes * HEADROOM_SHARE;
  return {
    id: "storage-headroom",
    status: roomy ? "pass" : low ? "degraded" : "report",
    title: "Storage headroom",
    found: `${(availableBytes / GiB).toFixed(1)} GiB free of ${(totalBytes / GiB).toFixed(1)} GiB`,
    effect: low
      ? `Less than the ${Bytes.format(reserveOf(totalBytes))} kept for the host is free. alloco refuses backups and uploads on this filesystem; image downloads, builds, logs and certificates may fail.`
      : "Volume quotas do not cover images, build cache, logs, temporary backup files or certificates.",
    fix: roomy ? null : "Free space or grow the filesystem holding the volumes directory.",
  };
};

export interface OrganisationBudgets {
  readonly cpuMillis: number;
  readonly memoryBytes: number;
  readonly diskBytes: number;
  readonly unlimited: { readonly cpu: number; readonly memory: number; readonly disk: number };
}

export interface HostCapacity {
  readonly cpuMillis: number;
  readonly memoryBytes: number;
  readonly diskBytes: number;
}

interface BudgetDimension {
  readonly over: boolean;
  readonly overText: string;
  readonly summary: string;
  readonly unlimited: number;
}

const plusUnlimited = (text: string, unlimited: number) =>
  unlimited === 0 ? text : `${text} plus ${unlimited} unlimited`;

const budgetDimensions = (
  budgets: OrganisationBudgets,
  capacity: HostCapacity,
): ReadonlyArray<BudgetDimension> => {
  const dimensions: Array<BudgetDimension> = [];
  const { unlimited } = budgets;
  if (capacity.cpuMillis > 0) {
    const [budget, host] = [coresOf(budgets.cpuMillis), coresOf(capacity.cpuMillis)];
    dimensions.push({
      over: budgets.cpuMillis > capacity.cpuMillis,
      overText: `CPU budgets add up to ${budget} cores, ${coresOf(budgets.cpuMillis - capacity.cpuMillis)} more than the host has`,
      summary: plusUnlimited(`${budget} of ${host} cores`, unlimited.cpu),
      unlimited: unlimited.cpu,
    });
  }
  if (capacity.memoryBytes > 0) {
    const [budget, host] = [Bytes.format(budgets.memoryBytes), Bytes.format(capacity.memoryBytes)];
    dimensions.push({
      over: budgets.memoryBytes > capacity.memoryBytes,
      overText: `Memory budgets add up to ${budget}, ${Bytes.format(budgets.memoryBytes - capacity.memoryBytes)} more than the host has`,
      summary: plusUnlimited(`${budget} of ${host} memory`, unlimited.memory),
      unlimited: unlimited.memory,
    });
  }
  if (capacity.diskBytes > 0) {
    const [budget, host] = [Bytes.format(budgets.diskBytes), Bytes.format(capacity.diskBytes)];
    dimensions.push({
      over: budgets.diskBytes > capacity.diskBytes,
      overText: `Disk budgets add up to ${budget}, ${Bytes.format(budgets.diskBytes - capacity.diskBytes)} more than the host has`,
      summary: plusUnlimited(`${budget} of ${host} disk`, unlimited.disk),
      unlimited: unlimited.disk,
    });
  }
  return dimensions;
};

/**
 * Whether live organisations' configured budgets fit inside physical host CPU, memory and
 * volumes-filesystem disk. Overcommitting is allowed and surfaces as an advisory report rather
 * than blocking starts.
 */
export const organisationBudgets = (
  budgets: OrganisationBudgets,
  capacity: HostCapacity,
): Check => {
  const base = { id: "organisation-budgets", title: "Organisation budgets" };
  const dimensions = budgetDimensions(budgets, capacity);
  if (dimensions.length === 0) {
    return {
      ...base,
      status: "report",
      found: "the engine and host did not report physical CPU, memory or disk capacity",
      effect: "alloco cannot tell whether organisation budgets exceed physical host capacity.",
      fix: "Check that Docker /info reports NCPU and MemTotal and that the volumes directory exists.",
    };
  }
  const over = Arr.filter(dimensions, (dimension) => dimension.over);
  if (over.length > 0) {
    return {
      ...base,
      status: "report",
      found: Arr.join(
        Arr.map(over, (dimension) => dimension.overText),
        ". ",
      ),
      effect:
        "Servers across organisations can start past what the host physically has, risking CPU contention, OOM kills, or a full disk.",
      fix: "Lower organisation budgets so their total fits within the host, or leave them overcommitted if you rely on workloads not peaking together.",
    };
  }
  const open = Arr.some(dimensions, (dimension) => dimension.unlimited > 0);
  return {
    ...base,
    status: "pass",
    found: `Organisation budgets (${Arr.join(
      Arr.map(dimensions, (dimension) => dimension.summary),
      ", ",
    )}) fit within host capacity`,
    effect: open
      ? "Capped organisations together cannot reserve more than the host physically has; unlimited ones are bounded only by their servers' own limits."
      : "Organisations together cannot reserve more than the host physically has.",
    fix: null,
  };
};

type OwnerTable = "unit" | "operation" | "volume";

interface Owner {
  readonly label: string;
  readonly table: OwnerTable;
}

const OPERATION: Owner = { label: Label.operation, table: "operation" };

/**
 * Maps installation-labeled Docker object kinds to their owning DB table. Excludes installation-level
 * objects (gateway/volumes) and ephemeral probe containers (which carry no row ID label).
 */
const OWNERS: ReadonlyMap<string, ReadonlyArray<Owner>> = new Map<Kind, ReadonlyArray<Owner>>([
  ["server", [{ label: Label.unit, table: "unit" }]],
  ["installer", [OPERATION]],
  ["helper", [OPERATION]],
  ["builder", [OPERATION]],
  ["volume", [{ label: Label.volume, table: "volume" }]],
]);

interface Claimed {
  readonly type: "container" | "volume";
  readonly name: string;
  readonly table: OwnerTable;
  readonly id: string;
}

const claimOf = (type: Claimed["type"], name: string, labels: Labels): Option.Option<Claimed> =>
  Arr.findFirst(OWNERS.get(labels[Label.kind] ?? "") ?? [], (owner) => {
    const id = labels[owner.label];
    return id === undefined ? Option.none() : Option.some({ type, name, table: owner.table, id });
  });

const KnownRow = Schema.Struct({ owner: Schema.String, id: Schema.String });

const ORPHANS_NAMED = 10;

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

/** Reports installation-labeled containers/volumes missing from SQLite (advisory only; never auto-removed). */
const orphanedObjects = (
  orphans: Option.Option<ReadonlyArray<Pick<Claimed, "type" | "name">>>,
): Check => {
  const base = { id: "orphaned-objects", title: "Unknown engine objects" };
  if (Option.isNone(orphans)) {
    return {
      ...base,
      status: "report",
      found: "the engine did not list alloco's containers and volumes",
      effect: "Containers and volumes the database no longer knows cannot be found.",
      fix: "Check again once Docker answers.",
    };
  }
  if (orphans.value.length === 0) {
    return {
      ...base,
      status: "pass",
      found: "every alloco container and volume belongs to something in the database",
      effect: "Nothing alloco made runs or holds disk without the panel showing it.",
      fix: null,
    };
  }
  const containers = Arr.filter(orphans.value, (orphan) => orphan.type === "container").length;
  const volumes = orphans.value.length - containers;
  const names = Arr.map(Arr.take(orphans.value, ORPHANS_NAMED), (orphan) => orphan.name);
  const more = orphans.value.length - names.length;
  return {
    ...base,
    status: "report",
    found: `${Arr.join(
      [
        ...(containers > 0 ? [plural(containers, "container")] : []),
        ...(volumes > 0 ? [plural(volumes, "volume")] : []),
      ],
      " and ",
    )} the database does not know: ${Arr.join(names, ", ")}${more > 0 ? ` and ${more} more` : ""}`,
    effect:
      "alloco neither shows, runs nor removes them: they keep their disk, and a running one its memory and ports.",
    fix: "They are usually left from after the backup a restore-db put back, or from an update that was rolled back. Inspect them with docker, and remove those nobody needs.",
  };
};

/** Reports unit-labeled containers that are not the unit's server (`UnitContainer.holdingOf`; advisory only). */
const strayServers = (strays: Option.Option<ReadonlyArray<ContainerSummary>>): Check => {
  const base = { id: "stray-servers", title: "Servers alloco did not start" };
  if (Option.isNone(strays)) {
    return {
      ...base,
      status: "report",
      found: "the engine did not list alloco's server containers",
      effect: "A copy of a server running beside it cannot be found.",
      fix: "Check again once Docker answers.",
    };
  }
  if (strays.value.length === 0) {
    return {
      ...base,
      status: "pass",
      found: "every server container is the one alloco runs for its server",
      effect: "No copy of a server writes to its volumes beside it.",
      fix: null,
    };
  }
  const named = Arr.map(
    Arr.take(strays.value, ORPHANS_NAMED),
    (container) =>
      `${container.name} (${container.state}, labelled for ${container.labels[Label.unit] ?? "?"})`,
  );
  const more = strays.value.length - named.length;
  return {
    ...base,
    status: "report",
    found: `${plural(strays.value.length, "container")} carry a server's labels but are not the container alloco runs for it: ${Arr.join(named, ", ")}${more > 0 ? ` and ${more} more` : ""}`,
    effect:
      "alloco neither runs, stops nor removes them, and refuses backups, restores and file jobs on the volumes they mount: a running one may write to them beside the server.",
    fix: "Someone ran a second copy of the server. Check what it is with `docker inspect`, then stop and remove it with `docker rm -f`. Two listed for one server mean alloco recorded neither as it and acts on neither: remove the one that is not the server.",
  };
};
const findLostOrNone = (engine: EngineShape, readDb: ReadDb["Service"]) =>
  findLost(engine, readDb).pipe(
    Effect.asSome,
    Effect.catchIf(
      (error) => error._tag !== "EngineOffline",
      () => Effect.succeedNone,
    ),
  );

interface Found {
  readonly probe: HostProbe;
  readonly builder: Probe;
  readonly info: EngineInfo;
  readonly seccompGuard: SeccompGuardVerdict;
  readonly quotaVerdict: Option.Option<boolean>;
  readonly serving: boolean;
  readonly foreignGateways: ReadonlyArray<ForeignGateway>;
  readonly overlay: OverlayStatus;
  readonly usernsRemapOffset: number;
  readonly pool: AddressPool.Pool;
  readonly projectSubnets: ReadonlyArray<string>;
  readonly budgets: OrganisationBudgets;
  readonly orphans: Option.Option<ReadonlyArray<Pick<Claimed, "type" | "name">>>;
  readonly imageSpace: ImageSpace;
  readonly strays: Option.Option<ReadonlyArray<ContainerSummary>>;
  readonly lostVolumes: Effect.Success<ReturnType<typeof findLostOrNone>>;
  readonly self: ReadonlyArray<Check>;
}

const checksOf = (
  {
    probe,
    builder,
    info,
    seccompGuard,
    quotaVerdict,
    serving,
    foreignGateways,
    overlay,
    usernsRemapOffset,
    pool,
    projectSubnets,
    budgets,
    orphans,
    imageSpace,
    strays,
    lostVolumes,
    self,
  }: Found,
  ranAt: DateTime.Utc,
): ReadonlyArray<Catalog.NodeHealthCheck> => {
  const checks = [
    cgroupV2(probe),
    cgroupIo(probe),
    lsm(probe, info),
    seccomp(seccompGuard, quotaVerdict, probe.projectQuota.supported),
    projectQuotas(probe, quotaVerdict),
    builderCheck(builder),
    gatewayPorts(probe, serving, foreignGateways),
    gatewayOverlay(overlay),
    usernsRemap(probe, info, usernsRemapOffset),
    addressPool(pool, probe.routes, projectSubnets),
    cgroupDriver(info),
    loggingDriver(info),
    storageHeadroom(probe),
    organisationBudgets(budgets, {
      cpuMillis: info.ncpu * 1000,
      memoryBytes: info.memTotalBytes,
      diskBytes: probe.storageHeadroom.totalBytes,
    }),
    orphanedObjects(orphans),
    imageSpaceCheck(imageSpace),
    strayServers(strays),
    lostVolumesCheck(lostVolumes),
    ...self,
  ];
  const passes = (check: Check) => check.status === "pass";
  return Arr.map(
    [...Arr.filter(checks, (check) => !passes(check)), ...Arr.filter(checks, passes)],
    (check) => ({ ...check, ranAt }),
  );
};

const ChecksJson = Catalog.NodeHealthCheck.pipe(Schema.Array, Schema.fromJsonString);
const encodeChecks = Schema.encodeEffect(ChecksJson);
const StoredChecks = Schema.Struct({ health_checks_json: ChecksJson });

const BudgetTotalRow = Schema.Struct({
  cpu_millis: Schema.Finite,
  memory_bytes: Schema.Finite,
  disk_bytes: Schema.Finite,
  unlimited_cpu: Schema.Int,
  unlimited_memory: Schema.Int,
  unlimited_disk: Schema.Int,
});

const readBudgets = SqlClient.SqlClient.use(
  (sql) => sql`
    SELECT
      total(budget_cpu_millis) AS cpu_millis,
      total(budget_memory_bytes) AS memory_bytes,
      total(budget_disk_bytes) AS disk_bytes,
      count(*) - count(budget_cpu_millis) AS unlimited_cpu,
      count(*) - count(budget_memory_bytes) AS unlimited_memory,
      count(*) - count(budget_disk_bytes) AS unlimited_disk
    FROM organisation
    WHERE deleted_at IS NULL
  `,
).pipe(
  Rows.one(BudgetTotalRow),
  Effect.map((totals): OrganisationBudgets => ({
    cpuMillis: totals.cpu_millis,
    memoryBytes: totals.memory_bytes,
    diskBytes: totals.disk_bytes,
    unlimited: {
      cpu: totals.unlimited_cpu,
      memory: totals.unlimited_memory,
      disk: totals.unlimited_disk,
    },
  })),
);

export interface Options {
  readonly volumesDir?: string;
  /** Where managed files outside volumes are rendered (`ManagedFiles.Options.managedDir`). */
  readonly managedDir?: string;
  readonly usernsRemapOffset?: number;
  readonly workerImage?: string | undefined;
}

const make = Effect.fn("NodeProbe.make")(function* (options: Options = {}) {
  const host = yield* Host;
  const engine = yield* Engine;
  const authorizer = yield* Authorizer;
  const readDb = yield* ReadDb;
  const gateway = yield* CaddySync;
  const buildKit = yield* BuildKit;
  const quotaGuard = yield* QuotaGuard;
  const images = yield* ImageCollector;
  const pool = yield* AddressPool.AddressPool;
  const latest = yield* Ref.make(Option.none<Capabilities>());
  const probeSeq = yield* Ref.make(0);
  const volumesDir = options.volumesDir ?? DEFAULT_VOLUMES_DIR;
  const managedDir = options.managedDir ?? DEFAULT_MANAGED_DIR;
  const usernsRemapOffset = options.usernsRemapOffset ?? 0;
  const workerImage = options.workerImage;
  const startedAt = yield* Clock.currentTimeMillis;
  const probeRun = String(startedAt);
  const probePrefix = `${objectName(engine.installation, "seccomp-probe")}.`;
  const inFlight = new Set<string>();

  /** Removes leftover probe containers from interrupted runs or lost create responses. */
  const sweepProbes = (only?: string) =>
    engine.listContainers({ [Label.kind]: "helper" }).pipe(
      Effect.flatMap((found) =>
        Effect.forEach(
          Arr.filter(found, (container) =>
            only === undefined
              ? Str.startsWith(probePrefix)(container.name) && !inFlight.has(container.name)
              : container.name === only,
          ),
          (leftover) => engine.removeContainer(leftover.id, { force: true }).pipe(Effect.ignore),
          { concurrency: 1, discard: true },
        ),
      ),
      Effect.catchIf(
        (error) => error._tag !== "EngineOffline",
        () => Effect.void,
      ),
    );

  const findOrphans = Effect.gen(function* () {
    const containers = yield* engine.listContainers();
    const volumes = yield* engine.listVolumes();
    const recorded = yield* readDb.read(AppliedContainers.all);
    const strays = straysOf(engine.installation, containers, recorded);
    const claimed = Arr.getSomes([
      ...Arr.map(containers, (container) => claimOf("container", container.name, container.labels)),
      ...Arr.map(volumes, (volume) => claimOf("volume", volume.name, volume.labels)),
    ]);
    if (claimed.length === 0) return { orphans: claimed, strays };
    const ids = Arr.dedupe(Arr.map(claimed, (claim) => claim.id));
    const known = yield* readDb.read(
      SqlClient.SqlClient.use((sql) =>
        sql`
          SELECT 'unit' AS owner, id FROM unit WHERE ${sql.in("id", ids)}
          UNION ALL SELECT 'operation', id FROM operation WHERE ${sql.in("id", ids)}
          UNION ALL SELECT 'volume', id FROM volume WHERE ${sql.in("id", ids)}
        `.pipe(Rows.all(KnownRow)),
      ),
    );
    const rows = new Set(Arr.map(known, (row) => `${row.owner}/${row.id}`));
    const orphans = Arr.sort(
      Arr.filter(claimed, (claim) => !rows.has(`${claim.table}/${claim.id}`)),
      Order.mapInput(Order.String, (claim: Claimed) => claim.name),
    );
    return { orphans, strays };
  }).pipe(
    Effect.map(({ orphans, strays }) => ({
      orphans: Option.some<ReadonlyArray<Claimed>>(orphans),
      strays: Option.some(strays),
    })),
    Effect.catchIf(
      (error) => error._tag !== "EngineOffline",
      () => Effect.succeed({ orphans: Option.none(), strays: Option.none() }),
    ),
  );

  const findForeignGateways = Effect.fn("NodeProbe.findForeignGateways")(function* (
    lastError: { readonly tag: string; readonly detail: string } | null,
  ) {
    const live = yield* engine.listLiveMounters.pipe(
      Effect.orElseSucceed(
        (): ReadonlyArray<{ readonly name: string; readonly labels: Labels }> => [],
      ),
    );
    const containers = Arr.filterMap(live, (found): Result.Result<ForeignGateway, void> => {
      if (found.labels[Label.kind] !== "gateway") return Result.failVoid;
      const owner = Identity.whose(engine.installation, { labels: found.labels });
      return owner.kind === "foreign"
        ? Result.succeed({
            seen: `${Identity.describe(owner)} gateway runs here as ${found.name}`,
            container: found.name,
          })
        : Result.failVoid;
    });
    const answering: ReadonlyArray<ForeignGateway> =
      lastError?.tag === NOT_OURS ? [{ seen: lastError.detail, container: null }] : [];
    return [...containers, ...answering];
  });

  const runWorkerProbe = Effect.fn("NodeProbe.runWorkerProbe")(function* (
    info: EngineInfo,
    now: number,
  ): Effect.fn.Return<SeccompGuardVerdict, EngineOffline> {
    yield* sweepProbes();
    const engineSeccomp = Arr.some(info.securityOptions, Str.includes("name=seccomp"));
    if (!engineSeccomp) return { outcome: "failed", found: "the engine reports no seccomp" };
    if (workerImage === undefined) {
      return { outcome: "passed", found: "the engine filters system calls with seccomp" };
    }
    const seq = yield* Ref.updateAndGet(probeSeq, (n) => n + 1);
    const name = objectName(
      engine.installation,
      "seccomp-probe",
      probeRun,
      String(now),
      String(seq),
    );
    inFlight.add(name);
    // Register name-based cleanup before create so interrupted or lost responses leave no container behind.
    return yield* probeIn(name, workerImage).pipe(
      Effect.ensuring(
        sweepProbes(name).pipe(
          Effect.ignore,
          Effect.ensuring(
            Effect.sync(() => {
              inFlight.delete(name);
            }),
          ),
        ),
      ),
    );
  });

  const probeIn = Effect.fn("NodeProbe.probeIn")(function* (
    name: string,
    image: string,
  ): Effect.fn.Return<SeccompGuardVerdict, EngineOffline> {
    const created = yield* engine
      .createContainer({
        name,
        kind: "helper",
        image,
        user: { uid: PROBE_UID, gid: PROBE_GID },
        entrypoint: AllocoWorker.WORKER_ENTRYPOINT,
        cmd: ["probe"],
        resources: SMALL_LIMITS,
        mounts: [],
        network: { mode: "none" },
      })
      .pipe(
        Effect.asSome,
        Effect.catchIf(
          (error) => error._tag !== "EngineOffline",
          () => Effect.succeedNone,
        ),
      );
    if (Option.isNone(created)) return unanswered("could not create probe container");
    const containerId = created.value;
    return yield* Effect.gen(function* () {
      yield* engine.startContainer(containerId);
      const waited = yield* engine
        .waitContainer(containerId)
        .pipe(Effect.timeoutOption(PROBE_TIMEOUT));
      if (Option.isNone(waited)) {
        yield* engine.killContainer(containerId).pipe(Effect.ignore);
        return unanswered("probe container timed out");
      }
      const chunks = yield* engine.logs(containerId).pipe(
        Stream.map((output) => decoder.decode(output.chunk)),
        Stream.runCollect,
      );
      return parseSeccompGuardOutput(waited.value.exitCode, Arr.join(chunks, ""));
    }).pipe(
      Effect.catchIf(
        (error) => error._tag !== "EngineOffline",
        (error) => Effect.succeed(unanswered(error.message)),
      ),
    );
  });

  const probe = Effect.gen(function* () {
    const found = yield* host.probeNode({ volumesDir });
    const info = yield* engine.info;
    const builder = yield* buildKit.probe.pipe(
      Effect.catch((error) => Effect.succeed({ usable: false, detail: error.message })),
    );
    const { appliedRevision, failures, lastError, overlay } = yield* gateway.status;
    const serving = appliedRevision !== null && failures === 0 && lastError === null;
    const foreignGateways = yield* findForeignGateways(lastError);
    const now = yield* Clock.currentTimeMillis;
    const budgets = yield* readDb.read(readBudgets);
    const projectSubnets = yield* readDb.read(AddressPool.projectSubnets);
    const { orphans, strays } = yield* findOrphans;
    const imageSpace = yield* images.space;
    const lostVolumes = yield* findLostOrNone(engine, readDb);
    const seccompGuard = yield* runWorkerProbe(info, now);
    // Only an answer moves the verdict: a probe that could not run keeps the last one.
    if (!found.projectQuota.supported) yield* quotaGuard.settle(false);
    else if (seccompGuard.outcome !== "inconclusive") {
      yield* quotaGuard.settle(seccompGuard.outcome === "passed");
    }
    const quotaVerdict = yield* quotaGuard.verdict;
    const nodeSelf = yield* NodeSelf;
    const container = yield* Effect.result(nodeSelf.container);
    const lastUpdate = yield* Effect.result(nodeSelf.lastUpdate);
    const managedInMemory = yield* Effect.result(host.inMemory(managedDir));
    const self = [
      ...Arr.getSomes([restartPolicyCheck(container), lastUpdateCheck(lastUpdate)]),
      managedFiles(managedDir, managedInMemory),
    ];
    const checks = checksOf(
      {
        probe: found,
        builder,
        info,
        seccompGuard,
        quotaVerdict,
        serving,
        foreignGateways,
        overlay,
        usernsRemapOffset,
        pool,
        projectSubnets,
        budgets,
        orphans,
        imageSpace,
        strays,
        lostVolumes,
        self,
      },
      DateTime.makeUnsafe(now),
    );
    // A failed inspect doesn't mean the node went away. Keep sampling its known cgroup.
    yield* Ref.update(latest, (previous) =>
      Option.some({
        cgroup:
          found.cgroup.version === "2"
            ? found.cgroup
            : { cpu: false, memory: false, pids: false, io: false },
        projectQuotas: Option.getOrElse(quotaVerdict, () => false),
        cgroupDriver: info.cgroupDriver,
        nodeContainerId: Result.isSuccess(container)
          ? Option.getOrUndefined(container.success)?.id
          : Option.getOrUndefined(previous)?.nodeContainerId,
        ipv6: hasPublicIpv6(found.ipv6),
      }),
    );
    const report: Catalog.NodeHealthReport = { checks };
    return { report, now };
  });

  const save = (report: Catalog.NodeHealthReport, now: number) =>
    Effect.flatMap(Effect.orDie(encodeChecks(report.checks)), (json) =>
      SqlClient.SqlClient.use((sql) =>
        Effect.as(sql`UPDATE installation SET health_checks_json = ${json} WHERE singleton = 1`, {
          result: report,
          events: [
            resourceChanged({
              scope: "node",
              resourceId: null,
              revision: null,
              kind: "node_health",
              now,
            }),
          ],
        }),
      ),
    );

  const store = (report: Catalog.NodeHealthReport, now: number) =>
    authorizer.runSystem("node health checks", "node.settings.update", {}, () => save(report, now));

  const runSystem: Shape["runSystem"] = Effect.flatMap(probe, ({ report, now }) =>
    store(report, now),
  );

  const engineDown: Shape["engineDown"] = Effect.fn("NodeProbe.engineDown")(function* (at) {
    const stored = yield* readDb
      .read(
        SqlClient.SqlClient.use((sql) =>
          sql`SELECT health_checks_json FROM installation WHERE singleton = 1`.pipe(
            Rows.oneOption(StoredChecks),
          ),
        ),
      )
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(stored)) return;
    const why = `Docker stopped answering at ${DateTime.formatIso(DateTime.makeUnsafe(at))}.`;
    const checks = Arr.map(stored.value.health_checks_json, (check) => unknownBecause(check, why));
    yield* store({ checks }, at).pipe(Effect.asVoid);
  });

  /** Settles the write before the node is probed: a refused caller costs no Docker or disk work. */
  const recheck: Shape["recheck"] = (principal) =>
    authorizer
      .authorize(principal, "node.settings.update", {})
      .pipe(
        Effect.flatMap((proof) =>
          Effect.flatMap(probe, ({ report, now }) =>
            authorizer.record(proof, () => save(report, now)),
          ),
        ),
      );

  // Wire on-demand probing so volume preparation waits for a real verdict instead of guessing.
  yield* quotaGuard.probeWith(
    runSystem.pipe(
      Effect.asVoid,
      Effect.catchCause((cause) =>
        Effect.logWarning("the seccomp guard probe did not answer", cause),
      ),
    ),
  );
  return NodeProbe.of({ runSystem, engineDown, recheck, capabilities: Ref.get(latest) });
});

export const layer = (options?: Options) => Layer.effect(NodeProbe, make(options));
