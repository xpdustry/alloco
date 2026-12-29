/** What the kernel says of this node in `/proc`, `/sys` and `statfs`. */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";

import { CgroupNotFound, fsError } from "./HostErrors.ts";
import type { CgroupMetrics, IoStat, Ipv6Probe, NodeProbe, Route, Storage } from "./HostResults.ts";
import * as Native from "./Native.ts";

/** `statfs` magic numbers of tmpfs and ramfs. */
const MEMORY_FILESYSTEMS: ReadonlySet<number> = new Set([0x01_02_19_94, 0x85_84_58_f6]);

/** `undefined` when the file is missing or cannot be read. */
const textOf = (file: string) => {
  try {
    return NodeFS.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
};

const wordsOf = (text: string) => text.split(/\s+/u).filter((word) => word !== "");
const rowsOf = (text = "") =>
  text
    .split("\n")
    .map(wordsOf)
    .filter((words) => words.length > 0);

const integer = (word: string | undefined) =>
  word !== undefined && /^\d+$/u.test(word) ? Number(word) : null;

export const counterIn = (file: string) => integer(textOf(file)?.trim());

const limitIn = (file: string) => {
  const text = textOf(file)?.trim();
  return text === "max" ? "max" : integer(text);
};

/** The number after `key` in a cgroup file such as `cpu.stat`: `null` without the file. */
export const fieldIn = (file: string, key: string) => {
  const text = textOf(file);
  return text === undefined
    ? null
    : (integer(rowsOf(text).find(([name]) => name === key)?.[1]) ?? 0);
};

const portOf = (address = "") => Number.parseInt(address.slice(address.lastIndexOf(":") + 1), 16);

/** The local ports in `/proc/net/{tcp,udp}{,6}` that `isHeld` keeps. */
const portsIn = (texts: ReadonlyArray<string | undefined>, isHeld: (row: Socket) => boolean) =>
  new Set(
    texts
      .flatMap((text) => rowsOf(text).slice(1))
      .filter(([, , remote, state]) => isHeld({ state, remotePort: portOf(remote) }))
      .map(([, local]) => portOf(local))
      .filter((port) => port > 0),
  );

interface Socket {
  readonly state: string | undefined;
  readonly remotePort: number;
}

const isListening = ({ state }: Socket) => state === "0A";
/** A UDP socket with a remote port is an outbound flow on an ephemeral port, such as a DNS lookup. */
const isBound = ({ remotePort }: Socket) => remotePort === 0;

const IFA_F_DADFAILED = 0x08;
const IFA_F_TENTATIVE = 0x40;
const RTF_UP = 0x1;
const RTF_REJECT = 0x200;

const ipv6Text = (hex: string) =>
  new URL(`http://[${(hex.match(/.{4}/gu) ?? []).join(":")}]`).hostname.slice(1, -1);

const isUnusable = (flags = "0") =>
  (Number.parseInt(flags, 16) & (IFA_F_DADFAILED | IFA_F_TENTATIVE)) !== 0;

const ipv6Of = (addresses: string | undefined, routes: string | undefined): Ipv6Probe => ({
  addresses: rowsOf(addresses).flatMap(([hex = "", , , scope, flags]) =>
    scope !== "00" || isUnusable(flags) || /^f[cd]/u.test(hex) ? [] : [ipv6Text(hex)],
  ),
  defaultRoute: rowsOf(routes).some(
    ([destination, prefix, , , , , , , flags = "0", device]) =>
      destination === "0".repeat(32) &&
      prefix === "00" &&
      device !== "lo" &&
      (Number.parseInt(flags, 16) & RTF_REJECT) === 0,
  ),
});

/** `/proc/net/route` prints addresses and masks as little-endian hex words. */
const octetsOf = (hex: string) => [...Buffer.from(hex, "hex")].toReversed();

const routesOf = (text: string | undefined): ReadonlyArray<Route> =>
  rowsOf(text)
    .slice(1)
    .flatMap(([device = "", destination = "", , flags = "0", , , , mask = ""]) => {
      if ((Number.parseInt(flags, 16) & RTF_UP) === 0) return [];
      const bits = octetsOf(mask).map((octet) => octet.toString(2));
      const prefix = bits.join("").replaceAll("0", "").length;
      return [{ device, destination: `${octetsOf(destination).join(".")}/${prefix}` }];
    });

/** The last mount over `path` in a `mountinfo` file, with the options of the mount and its filesystem. */
export const mountOf = (mountInfo: string | undefined, path: string) =>
  rowsOf(mountInfo)
    .map((words) => {
      const [fsType = "unknown", , superOptions = ""] = words.slice(words.indexOf("-") + 1);
      const [, , , , escaped = "", options = ""] = words;
      const mountPoint = escaped.replaceAll(/\\(?<octal>[0-7]{3})/gu, (_, octal: string) =>
        String.fromCodePoint(Number.parseInt(octal, 8)),
      );
      return { mountPoint, fsType, options: [...options.split(","), ...superOptions.split(",")] };
    })
    .filter(({ mountPoint }) => mountPoint === "/" || `${path}/`.startsWith(`${mountPoint}/`))
    .reduce<{ mountPoint: string; fsType: string; options: Array<string> } | undefined>(
      (best, mount) => (mount.mountPoint.length >= (best?.mountPoint.length ?? 0) ? mount : best),
      undefined,
    );

const PROJECT_QUOTA_OPTIONS = new Set(["prjquota", "prjjquota", "pquota"]);

/** `quotactl_fd` came with Linux 5.14. */
const hasQuotactlFd = (release: string) => {
  const [major = 0, minor = 0] = release.split(".").map((part) => Number.parseInt(part, 10));
  return major > 5 || (major === 5 && minor >= 14);
};

const quotaOf = (mountInfo: string | undefined, path: string, release: string) => {
  const mount = mountOf(mountInfo, path);
  const fsType = mount?.fsType ?? "unknown";
  const isMounted =
    (fsType === "ext4" || fsType === "xfs") &&
    mount?.options.some((option) => PROJECT_QUOTA_OPTIONS.has(option)) === true;
  if (!isMounted) {
    const detail = `${fsType} at ${path} is not mounted with project quotas`;
    return { supported: false, fsType, detail };
  }
  return hasQuotactlFd(release)
    ? { supported: true, fsType, detail: `${fsType} with project quotas` }
    : { supported: false, fsType, detail: `kernel ${release} predates quotactl_fd (5.14)` };
};

const attemptAsync = <A>(operation: string, path: string, run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: fsError(operation, path) });

export const storageOf = (path: string) =>
  Effect.map(
    attemptAsync("statfs", path, () =>
      Promise.all([NodeFS.promises.statfs(path), NodeFS.promises.stat(path)]),
    ),
    ([stats, stat]): Storage => ({
      device: String(stat.dev),
      availableBytes: stats.bavail * stats.bsize,
      totalBytes: stats.blocks * stats.bsize,
      blockBytes: stats.bsize,
      availableFiles: stats.ffree,
      totalFiles: stats.files,
    }),
  );

const NO_STORAGE: Storage = {
  device: "",
  availableBytes: 0,
  totalBytes: 0,
  blockBytes: 0,
  availableFiles: 0,
  totalFiles: 0,
};

/** Whether `path` is on a filesystem kept in memory, never written to a disk. */
export const inMemory = (path: string) =>
  Effect.map(
    attemptAsync("statfs", path, () => NodeFS.promises.statfs(path)),
    ({ type }) => MEMORY_FILESYSTEMS.has(type),
  );

/** Whether files below `from` can be cloned into the directory `into`, sharing their blocks. */
export const canClone = Effect.fn("Host.canClone")(function* (from: string, into: string) {
  const [source, scratch] = yield* Effect.all([storageOf(from), storageOf(into)], {
    concurrency: 1,
  });
  if (source.device !== scratch.device) return false;
  // A filesystem without unnamed files is none that clones.
  return yield* Effect.try({
    try: () => Native.clonesIn(into),
    catch: fsError("clone", into),
  }).pipe(
    Effect.catchIf(
      ({ detail }) => /EOPNOTSUPP|ENOTSUP|EISDIR/u.test(detail),
      () => Effect.succeed(false),
    ),
  );
});

/** `root` is where `/proc` and `/sys` are. */
export const make = (root: string) => {
  const read = (file: string) => textOf(NodePath.join(root, file));

  /** Whole disks a RAID, LVM or dm-crypt device is built on: `io.stat` never lists partitions. */
  const readDisksUnder = (device: string): ReadonlyArray<string> => {
    const slaves = NodePath.join(root, "sys/dev/block", device, "slaves");
    if (!NodeFS.existsSync(slaves)) return [];
    return NodeFS.readdirSync(slaves).flatMap((name) => {
      const dir = NodeFS.realpathSync(NodePath.join(slaves, name));
      const disk = NodeFS.existsSync(`${dir}/partition`) ? NodePath.dirname(dir) : dir;
      const id = textOf(`${disk}/dev`)?.trim() ?? "";
      return [id, ...readDisksUnder(id)];
    });
  };
  // Kept for the process's life: metrics ask every two seconds, and stacks rarely change.
  const known = new Map<string, ReadonlyArray<string>>();
  const disksUnder = (device: string) => {
    const disks = known.get(device) ?? readDisksUnder(device);
    known.set(device, disks);
    return disks;
  };

  /** The kernel counts one write to a RAID1 array on the array and again on each of its disks. */
  const ioOf = (file: string): IoStat | null => {
    const text = textOf(file);
    if (text === undefined) return null;
    const devices = rowsOf(text);
    const covered = new Set(devices.flatMap(([device = ""]) => disksUnder(device)));
    const sum = (key: string) =>
      devices
        .filter(([device = ""]) => !covered.has(device))
        .flatMap((pairs) => pairs.filter((pair) => pair.startsWith(`${key}=`)))
        .reduce((total, pair) => total + Number(pair.slice(key.length + 1)), 0);
    return { readBytes: sum("rbytes"), writeBytes: sum("wbytes") };
  };

  /** Synchronous: cgroup files are kernel memory, and metrics read them all every two seconds. */
  const readCgroupMetrics = (path: string): Effect.Effect<CgroupMetrics, CgroupNotFound> =>
    Effect.suspend(() => {
      if (!NodeFS.existsSync(path)) return CgroupNotFound.make({ path });
      const usageUsec = fieldIn(`${path}/cpu.stat`, "usage_usec");
      const oomKill = fieldIn(`${path}/memory.events`, "oom_kill");
      return Effect.succeed({
        cpu: usageUsec === null ? null : { usageUsec },
        memory: {
          current: counterIn(`${path}/memory.current`),
          max: limitIn(`${path}/memory.max`),
          swapMax: limitIn(`${path}/memory.swap.max`),
          events: oomKill === null ? null : { oomKill },
        },
        io: ioOf(`${path}/io.stat`),
        pids: { current: counterIn(`${path}/pids.current`), max: limitIn(`${path}/pids.max`) },
      });
    });

  const lsmOf = (): NodeProbe["lsm"] => {
    if (read("sys/module/apparmor/parameters/enabled")?.trim() === "Y") {
      return { kind: "apparmor", detail: "AppArmor enabled" };
    }
    const selinux = read("sys/fs/selinux/enforce")?.trim();
    if (selinux !== undefined) {
      return { kind: "selinux", detail: `SELinux ${selinux === "1" ? "enforcing" : "permissive"}` };
    }
    return { kind: "none", detail: "neither AppArmor nor SELinux is enabled" };
  };

  const ipv6 = () => ipv6Of(read("proc/net/if_inet6"), read("proc/net/ipv6_route"));
  const listening = () => portsIn([read("proc/net/tcp"), read("proc/net/tcp6")], isListening);

  const probeNode = Effect.fn("Host.probeNode")(function* (options: {
    readonly volumesDir: string;
    readonly gatewayPorts: { readonly httpPort: number; readonly httpsPort: number };
  }) {
    const { volumesDir, gatewayPorts } = options;
    const storageHeadroom = yield* Effect.orElseSucceed(storageOf(volumesDir), () => NO_STORAGE);
    const volumes = yield* Effect.orElseSucceed(
      attemptAsync("realpath", volumesDir, () => NodeFS.promises.realpath(volumesDir)),
      () => volumesDir,
    );
    const kernelVersion = read("proc/sys/kernel/osrelease")?.trim() ?? "";
    const controllers = read("sys/fs/cgroup/cgroup.controllers");
    const enabled = wordsOf(controllers ?? "");
    const isV1 = NodeFS.existsSync(NodePath.join(root, "sys/fs/cgroup/memory"));
    const tcp = listening();
    const probe: NodeProbe = {
      kernelVersion,
      cgroup: {
        version: controllers === undefined ? (isV1 ? "1" : "none") : "2",
        cpu: enabled.includes("cpu"),
        memory: enabled.includes("memory"),
        pids: enabled.includes("pids"),
        io: enabled.includes("io"),
      },
      lsm: lsmOf(),
      projectQuota: quotaOf(read("proc/self/mountinfo"), volumes, kernelVersion),
      portsFree: { http: !tcp.has(gatewayPorts.httpPort), https: !tcp.has(gatewayPorts.httpsPort) },
      ipv6: ipv6(),
      storageHeadroom,
      routes: routesOf(read("proc/net/route")),
    };
    return probe;
  });

  return {
    probeNode,
    readCgroupMetrics,
    probeIpv6: Effect.sync(ipv6),
    portsInUse: Effect.sync(() => ({
      tcp: listening(),
      udp: portsIn([read("proc/net/udp"), read("proc/net/udp6")], isBound),
    })),
  };
};
