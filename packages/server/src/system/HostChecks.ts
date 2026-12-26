import { Bytes, Catalog } from "@alloco/contract";
import type { EngineInfo } from "@alloco/runtime/engine/EngineTypes.ts";
import { type NodeProbe as HostProbe } from "@alloco/runtime/host/HostResults.ts";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Str from "effect/String";

import * as AddressPool from "#catalog/AddressPool.ts";
import { belowReserve, reserveOf } from "#storage/DiskRoom.ts";

export type Check = Omit<Catalog.NodeHealthCheck, "ranAt">;

const GiB = 1024 ** 3;

const HEADROOM_SHARE = 0.1;

/** CPUs as people count them: 2.5 for 2500 millicores. */
export const coresOf = (millis: number) => String(millis / 1000);

const CGROUP_CONTROLLERS = ["cpu", "memory", "pids"] as const;

const cgroupFound = (version: string, missing: ReadonlyArray<string>) => {
  if (version !== "2") return `cgroup ${version}`;
  return missing.length === 0
    ? "cgroup v2 with cpu, memory and pids"
    : `cgroup v2, missing ${Arr.join(missing, ", ")}`;
};

export const cgroupV2 = ({ cgroup }: HostProbe): Check => {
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

export const cgroupIo = (probe: HostProbe): Check => ({
  id: "cgroup-io",
  status: probe.cgroup.io ? "pass" : "degraded",
  title: "cgroup v2 io controller",
  found: probe.cgroup.io ? "io controller enabled" : "no io controller",
  effect: probe.cgroup.io
    ? "Disk read and write graphs work."
    : "Disk read and write graphs are off.",
  fix: probe.cgroup.io ? null : "Enable the io controller in the root cgroup's subtree_control.",
});

export const lsm = (probe: HostProbe, info: EngineInfo): Check => {
  const engine = info.lsm;
  const status = engine === "apparmor" ? "pass" : engine === "selinux" ? "report" : "degraded";
  // AppArmor loads profiles through securityfs, which Alpine does not always mount.
  const cannotLoad = engine === "none" && probe.lsm.kind === "apparmor";
  return {
    id: "lsm",
    status,
    title: "Linux security module",
    found: `${probe.lsm.detail}; the engine applies ${engine === "none" ? "no LSM" : engine}`,
    effect:
      status === "pass"
        ? "Containers run confined by alloco's AppArmor profile."
        : status === "report"
          ? "SELinux default labels apply; alloco has not been qualified on SELinux."
          : "Hardening is reduced: no LSM confines containers.",
    fix:
      status === "pass"
        ? null
        : cannotLoad
          ? "The kernel has AppArmor enabled, but alloco cannot load profiles without securityfs. Run `mount -t securityfs securityfs /sys/kernel/security` and add it to /etc/fstab, then restart alloco."
          : "Install and enable AppArmor, then restart alloco.",
  };
};

export const hostFirewall = ({ forwardingRefused }: EngineInfo): Check => {
  const base = { id: "host-firewall", title: "Host firewall" };
  if (forwardingRefused.length === 0) {
    return {
      ...base,
      status: "pass",
      found: "No rule in the iptables FORWARD chain refuses all container traffic",
      effect: "Servers reach the network. The host's own bans also cover their published ports.",
      fix: null,
    };
  }
  const families = Arr.join(forwardingRefused, " and ");
  return {
    ...base,
    status: "degraded",
    found: `A rule in the iptables FORWARD chain refuses all ${families} traffic before alloco's rules`,
    effect: `Servers cannot reach the network over ${families}, and nobody can reach their published ports over ${families}.`,
    fix: `Remove the REJECT or DROP rule without conditions from the ${families} FORWARD chain. To keep refusing other traffic, set the chain's policy to DROP instead (iptables -P FORWARD DROP, or ip6tables for IPv6). With ufw, run: ufw default deny routed`,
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

/**
 * Checks that the address pool shares no address with a host route other than alloco's own:
 * project bridges, and the builds subnet on the builds bridge. Other bridges, VPNs and LANs all
 * have one.
 */
export const addressPool = (
  pool: AddressPool.Pool,
  routes: HostProbe["routes"],
  own: { readonly projectSubnets: ReadonlyArray<string>; readonly buildsBridge: string },
): Check => {
  const cidr = AddressPool.format(pool);
  const projects = new Set(own.projectSubnets);
  const builds = AddressPool.buildsSubnet(pool);
  const isOwn = (route: HostProbe["routes"][number]) =>
    projects.has(route.destination) ||
    (route.destination === builds && route.device === own.buildsBridge);
  const clashing = Arr.filter(
    routes,
    (route) =>
      !Str.endsWith("/0")(route.destination) &&
      !isOwn(route) &&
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
    effect: "A project whose subnet falls in the overlap cannot reach those addresses.",
    fix: "Set ALLOCO_ADDRESS_POOL (install.sh --reconfigure --address-pool) to a private /16 nothing on this host uses; existing projects keep their subnets.",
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
