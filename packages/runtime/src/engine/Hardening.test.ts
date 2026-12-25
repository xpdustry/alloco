import { FileMode, Ownership } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Redacted from "effect/Redacted";

import * as Policy from "./ContainerPolicy.ts";
import type { ContainerCreateSpec } from "./EngineTypes.ts";
import * as Hardening from "./Hardening.ts";
import { Label, carries, objectName } from "./Labels.ts";
import * as Seccomp from "./Seccomp.ts";

const MiB = 1024 * 1024;
const node: Hardening.NodeContext = { installation: "inst1", lsm: "apparmor" };

const server = {
  name: objectName("inst1", "unt_1"),
  kind: "server",
  labels: { [Label.unit]: "unt_1", [Label.project]: "prj_1" },
  image: "itzg/minecraft-server@sha256:abc",
  user: { uid: Ownership.containerUid(1000), gid: Ownership.containerGid(1000) },
  groupAdd: [2001],
  capAdd: ["NET_BIND_SERVICE"],
  env: { EULA: "TRUE", RCON_PASSWORD: { secret: Redacted.make("hunter2"), version: "scv_1" } },
  resources: { cpuMillis: 1500, memoryBytes: 3072 * MiB },
  tmpfs: [
    {
      path: "/run/mysqld",
      sizeBytes: 16 * MiB,
      mode: FileMode.tmpfsOf({
        owner: { r: true, w: true, x: true },
        group: { r: true, x: true },
        other: { r: true, x: true },
      }),
    },
  ],
  mounts: [
    { type: "volume", name: "alloco.inst1.vol_1", target: "/data" },
    {
      type: "file",
      source: "/srv/alloco/files/unt_1/server.properties",
      target: "/data/server.properties",
    },
    { type: "folder", source: "/srv/shared", target: "/shared", readOnly: true },
  ],
  network: {
    mode: "bridge",
    network: "alloco.inst1.prj_1",
    ipv4Address: "10.88.1.10",
    aliases: ["survival"],
  },
  ports: [{ containerPort: 25565, protocol: "tcp", hostIp: "0.0.0.0", hostPort: 25565 }],
  console: true,
} satisfies ContainerCreateSpec;

/** Every 32-bit request one ALLOW rule's mask admits. */
const allowedRequestCount = Arr.reduce(Seccomp.allowedIoctlRules, 0, (total, rule) => {
  const mask = rule.args?.[0]?.value ?? 0;
  return total + 2 ** 32 - mask;
});

const admits = (rule: Seccomp.SeccompRule, request: number) => {
  const arg = rule.args?.[0];
  return arg !== undefined && (request & arg.value) >>> 0 === arg.valueTwo;
};

describe("runtime/engine/Hardening", () => {
  it("applies the full baseline to a server", () => {
    const resolved = Policy.resolve(server, node);
    assert.deepInclude(resolved, {
      user: { uid: 1000, gid: 1000 },
      groups: [2001],
      capabilities: ["NET_BIND_SERVICE"],
      noNewPrivileges: true,
      seccomp: "alloco",
      systemPaths: "masked",
      rootfs: { bytes: 4096 * MiB, readOnly: false },
      shmBytes: 768 * MiB,
      sysctls: { "net.ipv4.ip_unprivileged_port_start": "0" },
      restart: "never",
      init: true,
      output: "logged",
      console: true,
    });
    assert.deepStrictEqual(Policy.envLines(resolved.process), [
      "EULA=TRUE",
      "RCON_PASSWORD=hunter2",
    ]);
  });

  it("makes a root filesystem read-only only when the spec asks", () => {
    for (const kind of ["server", "helper", "installer", "builder", "gateway"] as const) {
      const spec = { ...server, kind };
      assert.isFalse(Policy.resolve(spec, node).rootfs.readOnly, kind);
      assert.isTrue(Policy.resolve({ ...spec, readOnlyRootfs: true }, node).rootfs.readOnly, kind);
    }
  });

  it("limits CPU as a quota on a fixed period and memory without swap, never to unlimited", () => {
    assert.deepStrictEqual(Policy.resolve(server, node).limits, {
      cpuPeriodMicros: 100_000,
      cpuQuotaMicros: 150_000,
      memoryBytes: 3072 * MiB,
      swapBytes: 0,
      pids: 512,
    });
    assert.deepInclude(
      Policy.limitsOf({ cpuMillis: 250, memoryBytes: 256 * MiB, pidsLimit: 9000 }),
      { cpuQuotaMicros: 25_000, memoryBytes: 256 * MiB, pids: 4096 },
    );
    // The kernel and runc read 0 and -1 as unlimited.
    assert.deepInclude(Policy.limitsOf({ cpuMillis: 0, memoryBytes: -1, pidsLimit: 0 }), {
      cpuQuotaMicros: 1000,
      memoryBytes: 6 * MiB,
      pids: 1,
    });
  });

  it("confines under the node's own security module", () => {
    const lsmOf = (lsm: Hardening.Lsm) => Policy.resolve(server, { ...node, lsm }).lsm;
    assert.deepStrictEqual(lsmOf("apparmor"), { module: "apparmor", profile: "default" });
    assert.deepStrictEqual(lsmOf("selinux"), { module: "selinux" });
    assert.deepStrictEqual(lsmOf("none"), { module: "none" });
  });

  it("mounts a sized tmpfs at the defaults and recipe paths", () => {
    const bodyOf = (spec: ContainerCreateSpec) => {
      const { tmpfs, shmBytes } = Policy.resolve(spec, node);
      return {
        shmBytes,
        tmpfs: Object.fromEntries(
          Arr.map(tmpfs, ({ path, exec, bytes, mode }) => [
            path,
            { exec, bytes, mode: FileMode.tmpfsToOctal(mode) },
          ]),
        ),
      };
    };
    const scaled = 768 * MiB;
    assert.deepStrictEqual(bodyOf(server).tmpfs, {
      "/tmp": { exec: true, bytes: scaled, mode: "1777" },
      "/run": { exec: false, bytes: 64 * MiB, mode: "1777" },
      "/var/tmp": { exec: true, bytes: scaled, mode: "1777" },
      "/run/mysqld": { exec: false, bytes: 16 * MiB, mode: "0755" },
    });

    const small = bodyOf({
      ...server,
      tmpfs: [],
      resources: { cpuMillis: 500, memoryBytes: 128 * MiB },
    });
    assert.strictEqual(small.shmBytes, 64 * MiB);
    assert.include(small.tmpfs["/tmp"], { exec: true, bytes: 64 * MiB });

    const installer = bodyOf({ ...server, kind: "installer", tmpfs: [] });
    assert.strictEqual(installer.shmBytes, scaled);
    assert.include(installer.tmpfs["/tmp"], { exec: true, bytes: scaled });

    for (const kind of ["helper", "gateway", "builder"] as const) {
      const worker = bodyOf({ ...server, kind, tmpfs: [] });
      assert.strictEqual(worker.shmBytes, 64 * MiB);
      assert.include(worker.tmpfs["/tmp"], { exec: false, bytes: 64 * MiB });
    }
  });

  it("mounts managed files and images read-only, whatever the spec asks", () => {
    const resolved = Policy.resolve(
      {
        ...server,
        mounts: [
          ...server.mounts,
          { type: "image", source: "postgres@sha256:def", target: "/image" },
        ],
      },
      node,
    );
    assert.deepStrictEqual(
      Arr.map(resolved.mounts, ({ kind, target, readOnly }) => [kind, target, readOnly]),
      [
        ["volume", "/data", false],
        ["bind", "/data/server.properties", true],
        ["bind", "/shared", true],
        ["image", "/image", true],
      ],
    );
  });

  it("labels with installation, kind and spec hash, and restarts only the gateway", () => {
    const { labels } = Policy.resolve(server, node);
    assert.deepStrictEqual(labels, {
      [Label.unit]: "unt_1",
      [Label.project]: "prj_1",
      [Label.installation]: "inst1",
      [Label.kind]: "server",
      [Label.spec]: Hardening.specHash(server),
    });
    assert.isTrue(carries(labels, { [Label.installation]: "inst1" }));
    assert.isFalse(carries(labels, { [Label.installation]: "other" }));
    assert.strictEqual(server.name, "alloco.inst1.unt_1");
    assert.strictEqual(Policy.resolve({ ...server, kind: "gateway" }, node).restart, "always");
  });

  it("knows a declared VOLUME by its path alone, trailing slashes aside", () => {
    const declared = ["/var/lib/postgresql/data/", "/data"];
    assert.deepStrictEqual(
      Arr.map(["/var/lib/postgresql/data", "/data/", "/home/app", "/data/plugins", "/"], (path) =>
        Hardening.declaresVolume(declared, path),
      ),
      [true, true, false, false, false],
    );
  });

  it("turns IPv6 off inside a server that listens on IPv4 only, which makes it a new container", () => {
    const only: ContainerCreateSpec = { ...server, ipv4Only: true };
    assert.deepStrictEqual(Policy.resolve(only, node).sysctls, {
      "net.ipv4.ip_unprivileged_port_start": "0",
      "net.ipv6.conf.all.disable_ipv6": "1",
    });
    assert.notStrictEqual(Hardening.specHash(only), Hardening.specHash(server));
  });

  it("hashes specs by content, and secrets by version only", () => {
    const reordered: ContainerCreateSpec = {
      ...server,
      labels: { [Label.project]: "prj_1", [Label.unit]: "unt_1" },
    };
    assert.strictEqual(Hardening.specHash(reordered), Hardening.specHash(server));
    assert.match(Hardening.specHash(server), /^[0-9a-f]{64}$/u);

    const rotatedValue = {
      ...server,
      env: { ...server.env, RCON_PASSWORD: { secret: Redacted.make("other"), version: "scv_1" } },
    };
    assert.strictEqual(Hardening.specHash(rotatedValue), Hardening.specHash(server));
    const newVersion = {
      ...server,
      env: { ...server.env, RCON_PASSWORD: { secret: Redacted.make("hunter2"), version: "scv_2" } },
    };
    assert.notStrictEqual(Hardening.specHash(newVersion), Hardening.specHash(server));
    assert.notStrictEqual(
      Hardening.specHash({ ...server, resources: { cpuMillis: 1000, memoryBytes: 3072 * MiB } }),
      Hardening.specHash(server),
    );
    const renamedDisplay: ContainerCreateSpec = {
      ...server,
      labels: {
        ...server.labels,
        [Label.organisationName]: "xpdustry",
        [Label.projectName]: "games",
        [Label.unitName]: "survival",
      },
    };
    assert.strictEqual(Hardening.specHash(renamedDisplay), Hardening.specHash(server));
    // A server's name reads those names too: renaming never recreates it.
    const renamed = { ...server, name: "xpdustry-games-survival.unt_1.0000" };
    assert.strictEqual(Hardening.specHash(renamed), Hardening.specHash(server));
    const helper: ContainerCreateSpec = { ...server, kind: "helper" };
    assert.notStrictEqual(
      Hardening.specHash({ ...helper, name: "alloco.inst1.op_1.1" }),
      Hardening.specHash(helper),
      "other kinds keep their name in the hash",
    );
  });

  it("applies init, healthchecks and host networking to the right container kinds", () => {
    // Pre-init hashes for workers and gateway. For servers, omit the display name too
    // (#74), so a change to the name policy cannot hide a missing init in the hash.
    const withoutInit = {
      server: "9dc4c777a54bbd68cdfc47219128547e20fe333e80b7545bd20f56cf5e37f9de",
      helper: "a667e7ffc2708469fa108286239f50b0f0d66aa1887d99701d792b64c008e7ce",
      gateway: "d8b0d95897d4af778025faabfa7303bac87f8012192c7db38ed75db4b578e228",
      installer: "cb0f3ccf336f43fd60384d2ad0c492cb21fdf1c8fddda525bc204fb25a0215dd",
      builder: "179ed6178c1cb1da89291352b25d7d9968e9c615b7571836ff5c27dc16305024",
    };
    for (const spec of [
      { ...server, kind: "server" },
      { ...server, kind: "helper" },
      { ...server, kind: "gateway" },
      { ...server, kind: "installer" },
      { ...server, kind: "builder" },
    ] as const) {
      const { kind } = spec;
      const resolved = Policy.resolve(spec, node);
      assert.strictEqual(resolved.init, kind === "server", kind);
      assert.strictEqual(Hardening.specHash(spec) === withoutInit[kind], kind !== "server", kind);
      assert.strictEqual(resolved.imageHealthcheck, kind === "server" || kind === "gateway", kind);
      const refusal = Hardening.hostNetworkRefusal({ kind, network: { mode: "host" } });
      assert.strictEqual(refusal === undefined, kind === "gateway", kind);
    }
    assert.isUndefined(Hardening.hostNetworkRefusal({ kind: "server", network: { mode: "none" } }));
  });
});

describe("runtime/engine/Seccomp", () => {
  it("allows every ioctl request but the three quota escapes, which answer EPERM", () => {
    assert.strictEqual(allowedRequestCount, 2 ** 32 - 3);
    for (const request of Seccomp.BLOCKED_IOCTLS) {
      assert.isFalse(Arr.some(Seccomp.allowedIoctlRules, (rule) => admits(rule, request)));
    }
    assert.isTrue(Arr.some(Seccomp.allowedIoctlRules, (rule) => admits(rule, 0x54_13)));

    const blocked = Arr.filter(
      Seccomp.prefixEperm.syscalls,
      (rule) => rule.action === "SCMP_ACT_ERRNO" && rule.names.includes("ioctl"),
    );
    assert.deepStrictEqual(
      Arr.map(blocked, (rule) => [rule.args?.[0]?.valueTwo, rule.args?.[0]?.value, rule.errnoRet]),
      [
        [0x40_1c_58_20, 0xff_ff_ff_ff, 1],
        [0x40_08_66_02, 0xff_ff_ff_ff, 1],
        [0x40_04_66_02, 0xff_ff_ff_ff, 1],
      ],
    );
  });

  it("keeps the default deny and allows no other quota or attribute path", () => {
    const profile = Seccomp.prefixEperm;
    assert.strictEqual(profile.defaultAction, "SCMP_ACT_ERRNO");
    const allowed = Arr.flatMap(
      Arr.filter(profile.syscalls, (rule) => rule.action === "SCMP_ACT_ALLOW"),
      (rule: Seccomp.SeccompRule): ReadonlyArray<string> =>
        rule.names.includes("ioctl") && (rule.args ?? []).length === 0
          ? ["unconditional ioctl"]
          : rule.names,
    );
    for (const name of [
      "unconditional ioctl",
      "quotactl",
      "quotactl_fd",
      "io_uring_setup",
      "io_uring_enter",
      "io_uring_register",
      "file_setattr",
    ]) {
      assert.notInclude(allowed, name);
    }
    assert.include(allowed, "openat");
    assert.isTrue(
      Arr.some(
        profile.archMap,
        (arch) =>
          arch.architecture === "SCMP_ARCH_X86_64" &&
          (arch.subArchitectures ?? []).includes("SCMP_ARCH_X86"),
      ),
    );
  });
});
