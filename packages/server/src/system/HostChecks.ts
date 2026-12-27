import { Bytes, Catalog } from "@alloco/contract";
import type { EngineInfo } from "@alloco/runtime/engine/EngineTypes.ts";
import { type NodeProbe as HostProbe } from "@alloco/runtime/host/HostResults.ts";
import * as Arr from "effect/Array";
import * as Num from "effect/Number";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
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

export const missingControllers = (cgroup: HostProbe["cgroup"]) =>
  Arr.filter(CGROUP_CONTROLLERS, (controller) => cgroup.version !== "2" || !cgroup[controller]);

const cgroupFound = (version: string, missing: ReadonlyArray<string>) => {
  if (version !== "2") return `cgroup ${version}`;
  return missing.length === 0
    ? "cgroup v2 with cpu, memory and pids"
    : `cgroup v2, missing ${Arr.join(missing, ", ")}`;
};

const CGROUP_FIX = [
  {
    text: "Take cgroup_disable off the host's kernel command line, and boot it with only cgroup v2 (systemd.unified_cgroup_hierarchy=1 with systemd).",
  },
];

export const cgroupV2 = ({ cgroup }: Pick<HostProbe, "cgroup">): Check => {
  const missing = missingControllers(cgroup);
  const pass = missing.length === 0;
  return {
    id: "cgroup-v2",
    status: pass ? "pass" : "degraded",
    title: pass ? "Server limits" : "The host cannot limit servers",
    found: cgroupFound(cgroup.version, missing),
    effect: pass
      ? "Every server runs with its CPU, memory and process limits enforced."
      : "Servers needing a missing controller's limit are refused, so none runs unenforced; its graphs are off, and without memory OOM counting is off too.",
    fix: pass ? null : CGROUP_FIX,
  };
};

export const cgroupIo = (probe: Pick<HostProbe, "cgroup">): Check => ({
  id: "cgroup-io",
  status: probe.cgroup.io ? "pass" : "degraded",
  title: probe.cgroup.io ? "Disk activity graphs" : "Disk activity graphs are off",
  found: probe.cgroup.io ? "io controller enabled" : "no io controller",
  effect: probe.cgroup.io
    ? "Disk read and write graphs work."
    : "Servers run normally, without disk read and write graphs.",
  fix: probe.cgroup.io ? null : CGROUP_FIX,
});

export const lsm = (probe: HostProbe, info: EngineInfo): Check => {
  const engine = info.lsm;
  const status = engine === "apparmor" ? "pass" : engine === "selinux" ? "report" : "degraded";
  // AppArmor loads profiles through securityfs, which Alpine does not always mount.
  const cannotLoad = engine === "none" && probe.lsm.kind === "apparmor";
  return {
    id: "lsm",
    status,
    title:
      status === "pass"
        ? "Container hardening"
        : status === "report"
          ? "Alloco is not tested with SELinux"
          : "Container hardening is reduced",
    found: `${probe.lsm.detail}; the engine applies ${engine === "none" ? "no LSM" : engine}`,
    effect:
      status === "pass"
        ? "Containers run confined by Alloco's AppArmor profile."
        : status === "report"
          ? "SELinux default labels apply to containers."
          : "No Linux security module confines containers.",
    fix:
      status === "pass"
        ? null
        : cannotLoad
          ? [
              {
                text: "Alloco needs securityfs to load AppArmor profiles. Mount it, add it to /etc/fstab, then restart Alloco:",
              },
              { command: "mount -t securityfs securityfs /sys/kernel/security" },
            ]
          : [{ text: "Install and enable AppArmor, then restart Alloco." }],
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
    title: "The host's firewall blocks servers",
    found: `A rule in the iptables FORWARD chain refuses all ${families} traffic before Alloco's rules`,
    effect: `Servers cannot reach the network over ${families}, and nobody can reach their published ports over ${families}.`,
    fix: [
      {
        text: `Remove the REJECT or DROP rule without conditions from the ${families} FORWARD chain.`,
      },
      { text: "To keep refusing other traffic, set the chain's policy to DROP. With ufw:" },
      { command: "ufw default deny routed" },
    ],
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
    title: active ? "Disk limits" : "Disk limits are not enforced",
    found:
      supported && !active
        ? `${probe.projectQuota.detail} (${pending ? "waiting on the seccomp guard" : "disabled: seccomp guard degraded"})`
        : probe.projectQuota.detail,
    effect: active
      ? "Disk limits are enforced by the kernel, Git builds' included."
      : pending
        ? "Preparing a new volume or a Git build's disk fails until the seccomp guard answers."
        : "Alloco measures disk use instead, and stops servers over their limit. Git builds have no limit.",
    fix: active
      ? null
      : supported
        ? [
            {
              text: "Fix the degraded Seccomp check so hard project quotas can be enabled safely.",
            },
          ]
        : [
            {
              text: "Put the volumes directory on ext4 (-O project,quota, mounted prjquota) or XFS (pquota), kernel 5.14 or later.",
            },
          ],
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
  alloco = "alloco",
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
  const base = { id: "address-pool", title: "Project networks" };
  if (clashing.length === 0) {
    return {
      ...base,
      status: "pass",
      found: `${cidr}, which no other network on this host uses`,
      effect: "Project networks come from the pool without hiding anything the host reaches.",
      fix: null,
    };
  }
  const others = Arr.filter(routes, ({ destination }) => !Str.endsWith("/0")(destination));
  const free = AddressPool.firstFree([
    cidr,
    ...own.projectSubnets,
    ...Arr.map(others, ({ destination }) => destination),
  ]);
  return {
    ...base,
    status: "degraded",
    title: "Project networks overlap another network",
    found: `${cidr} overlaps ${Arr.join(
      Arr.map(clashing, (route) => `${route.destination} on ${route.device}`),
      ", ",
    )}`,
    effect: "A project whose subnet falls in the overlap cannot reach those addresses.",
    fix: Option.match(free, {
      onNone: () => [{ text: "Free a private /16 on this host, then give it to new projects." }],
      onSome: (found) => [
        {
          text: "Give new projects a free range. Existing projects keep their networks, and Alloco restarts.",
        },
        {
          text: "Run this on the host, with the --root, --name and --socket of this node, if it has any:",
        },
        {
          command: `${alloco} install --reconfigure --address-pool ${AddressPool.format(found)}`,
        },
      ],
    }),
  };
};

const MANAGED = { id: "managed-files-memory", title: "Secret files in memory" } as const;

/** Whether the files rendered outside volumes, a server's secrets in them, stay off every disk. */
export const managedFiles = (
  directory: string,
  inMemory: Result.Result<boolean, { readonly message: string }>,
): Check => {
  if (Result.isFailure(inMemory)) {
    return {
      ...MANAGED,
      status: "report",
      title: "Secret files could not be checked",
      found: `${directory} could not be read: ${inMemory.failure.message}`,
      effect: "Where managed files outside volumes are kept could not be checked.",
      fix: [{ text: "Check that the node binds this directory." }],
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
        title: "Secret files would be written to a disk",
        found: `${directory} is on a disk`,
        effect: "Servers cannot start if a managed file outside a volume contains a secret.",
        fix: [
          {
            text: "Use a tmpfs mount for the managed directory on the host. Recreate the node container after changing its mounts.",
          },
        ],
      };
};

export type StorageUses = Omit<
  Catalog.HealthStorage,
  "availableBytes" | "totalBytes" | "neededBytes" | "otherBytes"
>;

const otherBytes = (usedBytes: number, uses: StorageUses) => {
  const sizes = [uses.volumeBytes, uses.buildCacheBytes, uses.imageBytes, uses.backupBytes];
  const known = Arr.filter(sizes, Predicate.isNotNull);
  return known.length < sizes.length ? null : Math.max(0, usedBytes - Num.sumAll(known));
};

export const bytesToFree = ({ availableBytes, totalBytes }: HostProbe["storageHeadroom"]) => {
  const wanted = Math.max(reserveOf(totalBytes), Math.ceil(totalBytes * HEADROOM_SHARE));
  return Math.max(0, wanted - availableBytes);
};

const atLeast = (bytes: number) => {
  const step = bytes >= GiB ? GiB / 10 : Bytes.MiB;
  return Bytes.format(Math.ceil(bytes / step) * step);
};

export const storageHeadroom = (
  probe: Pick<HostProbe, "storageHeadroom">,
  uses?: StorageUses,
): Check => {
  const { availableBytes, totalBytes } = probe.storageHeadroom;
  const base = { id: "storage-headroom", title: "Disk space" };
  if (totalBytes === 0) {
    return {
      ...base,
      status: "degraded",
      title: "Disk space is unknown",
      found: "The filesystem of the volumes directory reports no size.",
      effect: "Alloco cannot tell when the disk is full.",
      fix: [{ text: "Check that the volumes directory exists and can be read." }],
    };
  }
  const reserve = reserveOf(totalBytes);
  const neededBytes = bytesToFree(probe.storageHeadroom);
  if (neededBytes === 0) {
    return {
      ...base,
      status: "pass",
      found: `${Bytes.format(availableBytes)} free of ${Bytes.format(totalBytes)}`,
      effect: "Images, builds, logs and temporary backup files have room beside the volumes.",
      fix: null,
    };
  }
  const low = belowReserve(probe.storageHeadroom);
  const target =
    totalBytes * HEADROOM_SHARE > reserve ? `${HEADROOM_SHARE * 100}%` : Bytes.format(reserve);
  return {
    ...base,
    status: low ? "degraded" : "report",
    title: low ? "Disk is almost full" : "Disk is getting full",
    found: `Free ${atLeast(neededBytes)} to get back to ${target}`,
    effect: low
      ? `Less than ${Bytes.format(reserve)} is free, so Alloco refuses backups and uploads. Image downloads, builds, logs and certificates may fail.`
      : "Images, build cache, logs and temporary backup files need room too. Volume limits do not cover them.",
    fix: [{ text: "Delete what nobody needs from the largest volumes, or grow the disk." }],
    ...(uses === undefined
      ? {}
      : {
          storage: {
            availableBytes,
            totalBytes,
            neededBytes,
            ...uses,
            otherBytes: otherBytes(totalBytes - availableBytes, uses),
          },
        }),
  };
};
