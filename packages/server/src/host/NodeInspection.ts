import * as NodeFS from "node:fs";

import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Str from "effect/String";

import * as CgroupParse from "./CgroupParse.ts";
import { CgroupNotFound, fsError } from "./Errors.ts";
import * as Proc from "./Proc.ts";
import type { HostShape, Lsm, NodeProbe } from "./Results.ts";

const HTTP_PORT = 80;
const HTTPS_PORT = 443;

/** `statfs` magic numbers of the filesystems that live in memory: tmpfs and ramfs. */
const MEMORY_FILESYSTEMS: ReadonlySet<number> = new Set([0x01_02_19_94, 0x85_84_58_f6]);

/**
 * Where `alloco install` binds the host's `/etc/subuid` and `/etc/subgid`: the node container's own
 * files say nothing of the host's remap ranges.
 */
export const HOST_SUBORDINATE_IDS = { uid: "/host/etc/subuid", gid: "/host/etc/subgid" } as const;

export const make = (fs: FileSystem.FileSystem, path: Path.Path, root: string) => {
  const host = (...segments: ReadonlyArray<string>) => path.join(root, ...segments);

  const readText = (file: string) => fs.readFileString(file).pipe(Effect.orElseSucceed(() => ""));

  const readOptional = (file: string) => fs.readFileString(file).pipe(Effect.option);

  const deviceId = (dir: string) => Str.trim(NodeFS.readFileSync(path.join(dir, "dev"), "utf8"));

  /** Whole disks a RAID, LVM or dm-crypt device is built on: `io.stat` never lists partitions. */
  const readDisksUnder = (device: string): ReadonlyArray<string> => {
    try {
      const slaves = path.join(host("sys/dev/block"), device, "slaves");
      return NodeFS.readdirSync(slaves).flatMap((name) => {
        const dir = NodeFS.realpathSync(path.join(slaves, name));
        const disk = NodeFS.existsSync(path.join(dir, "partition")) ? path.dirname(dir) : dir;
        const id = deviceId(disk);
        return [id, ...readDisksUnder(id)];
      });
    } catch {
      return [];
    }
  };

  // Kept for the process's life: the metrics loop asks every two seconds, and stacks rarely change.
  const diskCache = new Map<string, ReadonlyArray<string>>();
  const disksUnder = (device: string) => {
    const known = diskCache.get(device) ?? readDisksUnder(device);
    diskCache.set(device, known);
    return known;
  };

  /**
   * Reads cgroupfs synchronously: its files are kernel memory that never waits on a disk, and the
   * metrics loop reads eight of them per running unit every two seconds, where async reads cost
   * ~50 KiB of allocation each round.
   */
  const readCgroupMetrics: HostShape["readCgroupMetrics"] = Effect.fn("Host.readCgroupMetrics")(
    function* (cgroupPath) {
      const textOf = (file: string) => {
        try {
          return NodeFS.readFileSync(path.join(cgroupPath, file), "utf8");
        } catch {
          return undefined;
        }
      };
      const read = <A>(file: string, parse: (text: string) => A | null): A | null => {
        const text = textOf(file);
        return text === undefined ? null : parse(text);
      };
      const metrics = yield* Effect.sync(() =>
        NodeFS.existsSync(cgroupPath)
          ? {
              cpu: read("cpu.stat", CgroupParse.cpuStat),
              memory: {
                current: read("memory.current", CgroupParse.counter),
                max: read("memory.max", CgroupParse.limit),
                swapMax: read("memory.swap.max", CgroupParse.limit),
                events: read("memory.events", CgroupParse.memoryEvents),
              },
              io: read("io.stat", (text) =>
                CgroupParse.totalIo(CgroupParse.ioStat(text), disksUnder),
              ),
              pids: {
                current: read("pids.current", CgroupParse.counter),
                max: read("pids.max", CgroupParse.limit),
              },
            }
          : undefined,
      );
      if (metrics === undefined) return yield* CgroupNotFound.make({ path: cgroupPath });
      return metrics;
    },
  );

  const probeLsm = Effect.gen(function* () {
    // securityfs is seldom mounted inside a container: no list says nothing of what the host runs.
    const listed = yield* readOptional(host("sys/kernel/security/lsm"));
    const apparmor = yield* readText(host("sys/module/apparmor/parameters/enabled"));
    const selinux = yield* readOptional(host("sys/fs/selinux/enforce"));
    const kind: Lsm =
      Str.trim(apparmor) === "Y" ? "apparmor" : Option.isSome(selinux) ? "selinux" : "none";
    const modules = Str.trim(Option.getOrElse(listed, () => ""));
    const detail =
      kind === "apparmor"
        ? "AppArmor enabled"
        : kind === "selinux"
          ? `SELinux ${Str.trim(Option.getOrElse(selinux, () => "")) === "1" ? "enforcing" : "permissive"}`
          : Option.isNone(listed)
            ? "neither AppArmor nor SELinux is enabled"
            : `neither AppArmor nor SELinux is enabled (active: ${modules === "" ? "none" : modules})`;
    return { kind, detail };
  });

  const readSubordinateIds = (bound: string, own: string) =>
    readOptional(host(bound)).pipe(
      Effect.flatMap(Option.match({ onNone: () => readText(host(own)), onSome: Effect.succeed })),
    );

  const probeQuota = Effect.fn("Host.probeQuota")(function* (volumesDir: string, release: string) {
    const real = yield* fs.realPath(volumesDir).pipe(Effect.orElseSucceed(() => volumesDir));
    const mountInfo = yield* readText(host("proc/self/mountinfo"));
    const mounts = Proc.mountInfo(mountInfo);
    const mount = Proc.mountOf(mounts, real);
    const fsType = mount?.fsType ?? "unknown";
    if (mount === undefined || !Proc.hasProjectQuota(mount)) {
      return {
        supported: false,
        fsType,
        detail: `${fsType} at ${real} is not mounted with project quotas`,
      };
    }
    if (!Proc.kernelAtLeast(release, 5, 14)) {
      return {
        supported: false,
        fsType,
        detail: `kernel ${Str.trim(release)} predates quotactl_fd (5.14)`,
      };
    }
    return { supported: true, fsType, detail: `${fsType} with project quotas` };
  });

  const storageOf: HostShape["storageOf"] = (target) =>
    Effect.tryPromise({
      try: () => Promise.all([NodeFS.promises.statfs(target), NodeFS.promises.stat(target)]),
      catch: fsError("statfs", target),
    }).pipe(
      Effect.map(([stats, stat]) => ({
        device: String(stat.dev),
        availableBytes: stats.bavail * stats.bsize,
        totalBytes: stats.blocks * stats.bsize,
        blockBytes: stats.bsize,
        availableFiles: stats.ffree,
        totalFiles: stats.files,
      })),
    );

  const inMemory: HostShape["inMemory"] = (target) =>
    Effect.tryPromise({
      try: () => NodeFS.promises.statfs(target),
      catch: fsError("statfs", target),
    }).pipe(Effect.map((stats) => MEMORY_FILESYSTEMS.has(stats.type)));

  const probeIpv6: HostShape["probeIpv6"] = Effect.gen(function* () {
    const addresses = yield* readText(host("proc/net/if_inet6"));
    const routes = yield* readText(host("proc/net/ipv6_route"));
    return {
      addresses: Proc.globalIpv6Addresses(addresses),
      defaultRoute: Proc.hasIpv6DefaultRoute(routes),
    };
  });

  const probeNode: HostShape["probeNode"] = Effect.fn("Host.probeNode")(function* ({ volumesDir }) {
    const osRelease = yield* readText(host("proc/sys/kernel/osrelease"));
    const release = Str.trim(osRelease);
    const controllers = yield* readOptional(host("sys/fs/cgroup/cgroup.controllers"));
    const v1 = yield* fs
      .exists(host("sys/fs/cgroup/memory"))
      .pipe(Effect.orElseSucceed(() => false));
    const enabled: ReadonlyArray<string> = Option.match(controllers, {
      onNone: () => [],
      onSome: CgroupParse.controllers,
    });
    const subuid = yield* readSubordinateIds(HOST_SUBORDINATE_IDS.uid, "etc/subuid");
    const subgid = yield* readSubordinateIds(HOST_SUBORDINATE_IDS.gid, "etc/subgid");
    const routes = yield* readText(host("proc/net/route"));
    const tcp = yield* readText(host("proc/net/tcp"));
    const tcp6 = yield* readText(host("proc/net/tcp6"));
    const listening = new Set([...Proc.listeningPorts(tcp), ...Proc.listeningPorts(tcp6)]);
    const storage = yield* storageOf(volumesDir).pipe(
      Effect.orElseSucceed(() => ({
        device: "",
        availableBytes: 0,
        totalBytes: 0,
        blockBytes: 0,
        availableFiles: 0,
        totalFiles: 0,
      })),
    );
    return {
      kernelVersion: release,
      cgroup: {
        version: Option.isSome(controllers) ? "2" : v1 ? "1" : "none",
        cpu: enabled.includes("cpu"),
        memory: enabled.includes("memory"),
        pids: enabled.includes("pids"),
        io: enabled.includes("io"),
      },
      lsm: yield* probeLsm,
      projectQuota: yield* probeQuota(volumesDir, release),
      portsFree: { http: !listening.has(HTTP_PORT), https: !listening.has(HTTPS_PORT) },
      ipv6: yield* probeIpv6,
      storageHeadroom: storage,
      subordinateIds: {
        uid: Proc.subordinateRanges(subuid),
        gid: Proc.subordinateRanges(subgid),
      },
      routes: Proc.ipv4Routes(routes),
    } satisfies NodeProbe;
  });

  const portsInUse: HostShape["portsInUse"] = Effect.gen(function* () {
    const [tcp, tcp6, udp, udp6] = yield* Effect.forEach(
      ["tcp", "tcp6", "udp", "udp6"],
      (file) => readText(host("proc/net", file)),
      { concurrency: 1 },
    );
    return {
      tcp: new Set([...Proc.listeningPorts(tcp ?? ""), ...Proc.listeningPorts(tcp6 ?? "")]),
      udp: new Set([...Proc.boundUdpPorts(udp ?? ""), ...Proc.boundUdpPorts(udp6 ?? "")]),
    };
  });

  return {
    probeNode,
    probeIpv6,
    portsInUse,
    storageOf,
    inMemory,
    readCgroupMetrics,
  } satisfies Pick<
    HostShape,
    "probeNode" | "probeIpv6" | "portsInUse" | "storageOf" | "inMemory" | "readCgroupMetrics"
  >;
};
