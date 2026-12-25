import { Ownership } from "@alloco/contract";
import { assert, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";

import * as Policy from "../ContainerPolicy.ts";
import type { ContainerCreateSpec } from "../EngineTypes.ts";
import { prefixEperm } from "../Seccomp.ts";
import * as OciSeccomp from "./OciSeccomp.ts";
import * as OciSpec from "./OciSpec.ts";
import * as UserNamespace from "./UserNamespace.ts";

type ServerSpec = ContainerCreateSpec<"server">;
const SPEC: ServerSpec = {
  kind: "server",
  name: "web",
  image: "alpine",
  user: { uid: Ownership.containerUid(1000), gid: Ownership.containerGid(1000) },
  resources: { cpuMillis: 500, memoryBytes: 64 * 1024 * 1024 },
  network: { mode: "bridge", network: "net" },
  ipv4Only: true,
  mounts: [
    { type: "folder", source: "/srv/deep", target: "/data/deep/er" },
    { type: "folder", source: "/srv/data", target: "/data" },
  ],
  env: { PATH: "/own", ADDED: "1" },
};
const MiB = 1024 * 1024;
const NODE = { installation: "test", lsm: "apparmor" } as const;
const BASE = UserNamespace.HostBase.make(28_672 * 65_536);

const parts = (changes: Partial<OciSpec.Parts> = {}): OciSpec.Parts => ({
  id: "0123456789abcdef",
  resolved: Policy.resolve(SPEC, NODE),
  image: { Cmd: ["serve"], Env: ["PATH=/image", "KEPT=1"], WorkingDir: "" },
  mounts: [
    { source: "/srv/deep", target: "/data/deep/er", readOnly: false },
    { source: "/srv/data", target: "/data", readOnly: true },
  ],
  etc: [{ source: "/run/etc/hosts", target: "/etc/hosts", readOnly: true }],
  images: [{ target: "/image", type: "overlay", source: "overlay", options: ["lowerdir=/s/1/fs"] }],
  hostBase: BASE,
  initPath: "/usr/bin/catatonit",
  architecture: "amd64",
  ...changes,
});

it.each([
  [{}, ["entry", "cmd"]],
  [{ cmd: [] }, ["entry", "cmd"]],
  [{ cmd: ["own"] }, ["entry", "own"]],
  [{ entrypoint: [] }, ["cmd"]],
  [{ entrypoint: ["own"] }, ["own"]],
  [{ entrypoint: ["own"], cmd: ["too"] }, ["own", "too"]],
])("merges %j with the image's command", (own, expected) => {
  const image = { Entrypoint: ["entry"], Cmd: ["cmd"] };
  assert.deepStrictEqual(OciSpec.argsOf({ env: {}, ...own }, image), expected);
});

it("keeps owners through the user namespace and mounts parents before children", () => {
  const { mounts, linux, process } = OciSpec.make(parts());
  const binds = Arr.filter(mounts, ({ source }) => source.startsWith("/srv/"));
  assert.deepStrictEqual(
    Arr.map(binds, ({ destination }) => destination),
    ["/data", "/data/deep/er"],
  );
  const mapping = [{ containerID: 0, hostID: BASE, size: 65_536 }];
  assert.isTrue(
    Arr.every(binds, ({ uidMappings }) => assert.deepStrictEqual(uidMappings, mapping) ?? true),
  );
  assert.deepStrictEqual(linux.uidMappings, mapping);
  assert.deepStrictEqual(process.env, ["PATH=/own", "HOSTNAME=0123456789ab", "KEPT=1", "ADDED=1"]);
  assert.strictEqual(process.cwd, "/");
});

const mountAt = ({ mounts }: OciSpec.Spec, path: string) =>
  mounts.find(({ destination }) => destination === path);

it("mounts an image and the node's own files read-only", () => {
  const spec = OciSpec.make(parts());
  assert.deepStrictEqual(mountAt(spec, "/image")?.options, ["lowerdir=/s/1/fs", "ro"]);
  assert.deepStrictEqual(mountAt(spec, "/etc/hosts"), {
    destination: "/etc/hosts",
    type: "bind",
    source: "/run/etc/hosts",
    options: ["rbind", "rprivate", "ro"],
  });
});

it("binds host paths privately, and writable only when asked", () => {
  const spec = OciSpec.make(parts());
  assert.deepInclude(mountAt(spec, "/data"), {
    type: "bind",
    options: ["rbind", "rprivate", "ro"],
  });
  assert.deepInclude(mountAt(spec, "/data/deep/er"), {
    type: "bind",
    options: ["rbind", "rprivate", "rw"],
  });
});

it("mounts the kernel's filesystems without devices, setuid files or writable sysfs", () => {
  const { mounts } = OciSpec.make(parts());
  const system = Arr.map(mounts.slice(0, 7), ({ destination, type, options }) => [
    destination,
    type,
    options.join(),
  ]);
  assert.deepStrictEqual(system, [
    ["/proc", "proc", "nosuid,noexec,nodev"],
    ["/dev", "tmpfs", "nosuid,strictatime,mode=755,size=65536k"],
    ["/dev/pts", "devpts", "nosuid,noexec,newinstance,ptmxmode=0666,mode=0620,gid=5"],
    ["/sys", "sysfs", "nosuid,noexec,nodev,ro"],
    ["/sys/fs/cgroup", "cgroup", "ro,nosuid,noexec,nodev"],
    ["/dev/mqueue", "mqueue", "nosuid,noexec,nodev"],
    ["/dev/shm", "tmpfs", `nosuid,noexec,nodev,mode=1777,size=${64 * MiB}`],
  ]);
});

it("lets programs run from a server's /tmp and from no other scratch directory", () => {
  const spec = OciSpec.make(parts());
  const scratch = (path: string) => {
    const mount = mountAt(spec, path);
    return [mount?.type, mount?.options.join()];
  };
  const size = `size=${64 * MiB},mode=1777`;
  assert.deepStrictEqual(scratch("/tmp"), ["tmpfs", `rw,exec,nosuid,nodev,${size}`]);
  assert.deepStrictEqual(scratch("/run"), ["tmpfs", `rw,noexec,nosuid,nodev,${size}`]);
});

it("gives the host's network, and no sysctl on it, to a gateway alone", () => {
  const networkOf = (spec: ContainerCreateSpec) => {
    const { linux } = OciSpec.make(parts({ resolved: Policy.resolve(spec, NODE) }));
    return {
      own: linux.namespaces.some(({ type }) => type === "network"),
      sysctls: Object.keys(linux.sysctl).length,
    };
  };
  assert.deepStrictEqual(networkOf(SPEC), { own: true, sysctls: 2 });
  assert.deepStrictEqual(networkOf({ ...SPEC, kind: "gateway", network: { mode: "host" } }), {
    own: false,
    sysctls: 0,
  });
});

const madeOf = (spec: ContainerCreateSpec, node: Policy.NodeContext = NODE) =>
  OciSpec.make(parts({ resolved: Policy.resolve(spec, node) }));
const made = (changes: Partial<ServerSpec>) => madeOf({ ...SPEC, ...changes });

it("isolates a container in namespaces of its own", () => {
  const typesOf = ({ linux }: OciSpec.Spec) => Arr.map(linux.namespaces, ({ type }) => type);
  const shared = ["mount", "pid", "ipc", "uts", "cgroup", "network"];
  assert.deepStrictEqual(typesOf(OciSpec.make(parts())), [...shared, "user"]);
  const unmapped = OciSpec.make(parts({ hostBase: null }));
  assert.deepStrictEqual(typesOf(unmapped), shared);
  assert.notProperty(unmapped.linux, "uidMappings");
  assert.notProperty(unmapped.linux, "gidMappings");
  assert.notProperty(mountAt(unmapped, "/data"), "uidMappings");
  assert.notProperty(mountAt(unmapped, "/data"), "gidMappings");
});

it("holds only the capabilities it was given, and only as root", () => {
  const capAdd = ["CHOWN", "CAP_SETUID"];
  const names = ["CAP_CHOWN", "CAP_SETUID"];
  const root = { uid: Ownership.containerUid(0), gid: Ownership.containerGid(0) };
  assert.deepStrictEqual(made({ capAdd }).process.capabilities, {
    bounding: names,
    effective: [],
    permitted: [],
  });
  assert.deepStrictEqual(made({ capAdd, user: root }).process.capabilities, {
    bounding: names,
    effective: names,
    permitted: names,
  });
  assert.deepStrictEqual(made({ user: root }).process.capabilities, {
    bounding: [],
    effective: [],
    permitted: [],
  });
});

it("confines every container but a nested builder", () => {
  const server = made({});
  assert.isTrue(server.process.noNewPrivileges);
  assert.strictEqual(server.process.apparmorProfile, "alloco-default");
  assert.deepStrictEqual(
    server.linux.seccomp,
    OciSeccomp.resolve(prefixEperm, { architecture: "amd64", capabilities: [] }),
  );
  assert.deepStrictEqual(server.linux.maskedPaths, [
    "/proc/acpi",
    "/proc/asound",
    "/proc/interrupts",
    "/proc/kcore",
    "/proc/keys",
    "/proc/latency_stats",
    "/proc/sched_debug",
    "/proc/scsi",
    "/proc/timer_list",
    "/proc/timer_stats",
    "/sys/devices/virtual/powercap",
    "/sys/firmware",
  ]);
  assert.deepStrictEqual(server.linux.readonlyPaths, [
    "/proc/bus",
    "/proc/fs",
    "/proc/irq",
    "/proc/sys",
    "/proc/sysrq-trigger",
  ]);

  const nested = madeOf({ ...SPEC, kind: "builder", userNamespaces: true });
  assert.isFalse(nested.process.noNewPrivileges);
  assert.notProperty(nested.process, "apparmorProfile");
  assert.notProperty(nested.linux, "seccomp");
  assert.deepStrictEqual(nested.linux.maskedPaths, []);
  assert.deepStrictEqual(nested.linux.readonlyPaths, []);
});

it("names an AppArmor profile only on a node that has AppArmor", () => {
  for (const lsm of ["selinux", "none"] as const) {
    assert.notProperty(madeOf(SPEC, { ...NODE, lsm }).process, "apparmorProfile");
  }
});

it("limits memory without swap, CPU, processes, open files and devices", () => {
  const { linux, process } = made({
    resources: { cpuMillis: 500, memoryBytes: 64 * MiB, pidsLimit: 100 },
  });
  assert.strictEqual(linux.cgroupsPath, "/alloco/0123456789abcdef");
  assert.deepStrictEqual(linux.resources, {
    devices: [{ allow: false, access: "rwm" }],
    memory: { limit: 64 * MiB, swap: 64 * MiB },
    cpu: { quota: 50_000, period: 100_000 },
    pids: { limit: 100 },
  });
  assert.deepStrictEqual(process.rlimits, [{ type: "RLIMIT_NOFILE", soft: 1024, hard: 524_288 }]);
  assert.strictEqual(process.oomScoreAdj, 0);
});

it("runs a server under an init that it cannot change", () => {
  const server = made({ cmd: ["serve", "--port", "80"] });
  assert.deepStrictEqual(server.process.args, ["/dev/init", "--", "serve", "--port", "80"]);
  assert.deepStrictEqual(mountAt(server, "/dev/init"), {
    destination: "/dev/init",
    type: "bind",
    source: "/usr/bin/catatonit",
    options: ["rbind", "rprivate", "ro"],
  });
  const helper = madeOf({ ...SPEC, kind: "helper", cmd: ["serve"] });
  assert.deepStrictEqual(helper.process.args, ["serve"]);
  assert.isUndefined(mountAt(helper, "/dev/init"));
});

it("runs as the given user, from the server's directory or else the image's", () => {
  const image = { Cmd: ["serve"], WorkingDir: "/image" };
  const cwdOf = (spec: Partial<ServerSpec>) =>
    OciSpec.make(parts({ image, resolved: Policy.resolve({ ...SPEC, ...spec }, NODE) })).process
      .cwd;
  assert.strictEqual(cwdOf({}), "/image");
  assert.strictEqual(cwdOf({ workingDir: "/own" }), "/own");
  const { terminal, user } = made({ groupAdd: [2001] }).process;
  assert.isFalse(terminal);
  assert.deepStrictEqual(user, { uid: 1000, gid: 1000, additionalGids: [2001] });
});

it.each([true, false])("follows the spec on a read-only root filesystem: %s", (readOnlyRootfs) => {
  assert.deepStrictEqual(made({ readOnlyRootfs }).root, {
    path: "rootfs",
    readonly: readOnlyRootfs,
  });
});

it("keeps the last value of a repeated variable, whole", () => {
  assert.deepStrictEqual(OciSpec.mergeEnv("OPTS=-a=1", "OTHER=x=y", "OPTS=-b=2"), [
    "OPTS=-b=2",
    "OTHER=x=y",
  ]);
});

it("resolves the seccomp profile for the node and the container's capabilities", () => {
  const allowed = (capabilities: ReadonlyArray<string>) =>
    Arr.flatMap(
      OciSeccomp.resolve(prefixEperm, { architecture: "arm64", capabilities }).syscalls,
      ({ names, action }) => (action === "SCMP_ACT_ALLOW" ? names : []),
    );
  const bare = allowed([]);
  assert.includeMembers(bare, ["arm_fadvise64_64", "ptrace", "read"]);
  assert.notIncludeMembers(bare, ["arch_prctl", "chroot", "bpf", "clone3", "quotactl"]);
  assert.include(allowed(["CAP_SYS_CHROOT"]), "chroot");
});

it("gives each container the lowest free range of host IDs", () => {
  const next = (...taken: ReadonlyArray<UserNamespace.HostBase>) =>
    Option.getOrNull(UserNamespace.free(taken));
  const second = UserNamespace.HostBase.make(BASE + 65_536);
  const third = UserNamespace.HostBase.make(BASE + 2 * 65_536);
  assert.strictEqual(next(), BASE);
  assert.strictEqual(next(third, BASE), second);
  const every = Arr.map(Arr.range(28_672, 32_766), (slot) =>
    UserNamespace.HostBase.make(slot * 65_536),
  );
  assert.isNull(next(...every));
});

it("finds the IDs a container's user namespace does not map", () => {
  assert.isUndefined(UserNamespace.outside([0, 1000, 65_535]));
  assert.strictEqual(UserNamespace.outside([1000, 65_536]), 65_536);
});
