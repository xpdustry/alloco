import { FileMode, Ownership } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Redacted from "effect/Redacted";

import * as Hardening from "./Hardening.ts";
import { Label, carries, objectName } from "./Labels.ts";
import type { ContainerCreateSpec } from "./Objects.ts";
import * as Seccomp from "./Seccomp.ts";

const MiB = 1024 * 1024;
const node: Hardening.NodeContext = { installation: "inst1", lsm: "apparmor" };

const server: ContainerCreateSpec = {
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
};

/** Every 32-bit request one ALLOW rule's mask admits. */
const allowedRequestCount = Arr.reduce(Seccomp.allowedIoctlRules, 0, (total, rule) => {
  const mask = rule.args?.[0]?.value ?? 0;
  return total + 2 ** 32 - mask;
});

const admits = (rule: Seccomp.SeccompRule, request: number) => {
  const arg = rule.args?.[0];
  return arg !== undefined && (request & arg.value) >>> 0 === arg.valueTwo;
};

describe("engine/Hardening", () => {
  it("applies the full baseline to a server", () => {
    const body = Hardening.createBody(server, node);
    const host = body.HostConfig;

    assert.strictEqual(body.User, "1000:1000");
    assert.deepStrictEqual(host.GroupAdd, ["2001"]);
    assert.strictEqual(host.Privileged, false);
    assert.deepStrictEqual(host.CapDrop, ["ALL"]);
    assert.deepStrictEqual(host.CapAdd, ["NET_BIND_SERVICE"]);
    assert.strictEqual(host.ReadonlyRootfs, true);
    assert.strictEqual(host.ShmSize, 768 * MiB);
    assert.deepStrictEqual(host.Sysctls, { "net.ipv4.ip_unprivileged_port_start": "0" });
    assert.deepStrictEqual(host.RestartPolicy, { Name: "no" });
    assert.strictEqual(host.Init, true);
    assert.deepStrictEqual(host.LogConfig, {
      Type: "json-file",
      Config: { "max-size": "10m", "max-file": "3" },
    });
    assert.deepStrictEqual(body.Env, ["EULA=TRUE", "RCON_PASSWORD=hunter2"]);
  });

  it("sends memory with equal swap and CPU as a quota on a fixed period, never NanoCpus", () => {
    const host = Hardening.createBody(server, node).HostConfig;
    assert.strictEqual(host.Memory, 3072 * MiB);
    assert.strictEqual(host.MemorySwap, host.Memory);
    assert.strictEqual(host.CpuPeriod, 100_000);
    assert.strictEqual(host.CpuQuota, 150_000);
    assert.strictEqual(host.PidsLimit, 512);
    assert.isFalse("NanoCpus" in host);

    assert.deepStrictEqual(
      Hardening.updateResourcesBody({ cpuMillis: 250, memoryBytes: 256 * MiB, pidsLimit: 9000 }),
      {
        CpuPeriod: 100_000,
        CpuQuota: 25_000,
        Memory: 256 * MiB,
        MemorySwap: 256 * MiB,
        PidsLimit: 4096,
      },
    );
    // Docker reads 0 and -1 as unlimited: nothing at or under them ever reaches it.
    assert.deepStrictEqual(
      Hardening.updateResourcesBody({ cpuMillis: 0, memoryBytes: -1, pidsLimit: 0 }),
      {
        CpuPeriod: 100_000,
        CpuQuota: 1000,
        Memory: 6 * MiB,
        MemorySwap: 6 * MiB,
        PidsLimit: 1,
      },
    );
  });

  it("adds no-new-privileges, the node's LSM and the prefix-eperm profile", () => {
    const optsOf = (lsm: Hardening.Lsm) =>
      Hardening.createBody(server, { ...node, lsm }).HostConfig.SecurityOpt;
    const seccomp = `seccomp=${Seccomp.prefixEpermJson}`;
    assert.deepStrictEqual(optsOf("apparmor"), [
      "no-new-privileges=true",
      "apparmor=docker-default",
      seccomp,
    ]);
    assert.deepStrictEqual(optsOf("selinux"), ["no-new-privileges=true", seccomp]);
    assert.deepStrictEqual(optsOf("none"), ["no-new-privileges=true", seccomp]);
    const { HostConfig } = Hardening.createBody(server, node);
    assert.notProperty(HostConfig, "MaskedPaths");
    assert.notProperty(HostConfig, "ReadonlyPaths");

    assert.strictEqual(
      Hardening.lsmOf(["name=apparmor", "name=seccomp,profile=builtin"]),
      "apparmor",
    );
    assert.strictEqual(
      Hardening.lsmOf(["name=seccomp,profile=builtin", "name=selinux"]),
      "selinux",
    );
    assert.strictEqual(Hardening.lsmOf(["name=seccomp,profile=builtin", "name=cgroupns"]), "none");
  });

  it("mounts a sized tmpfs at the defaults and recipe paths", () => {
    const scaled = 768 * MiB;
    assert.deepStrictEqual(Hardening.createBody(server, node).HostConfig.Tmpfs, {
      "/tmp": `rw,exec,nosuid,nodev,size=${scaled},mode=1777`,
      "/run": "rw,noexec,nosuid,nodev,size=67108864,mode=1777",
      "/var/tmp": `rw,exec,nosuid,nodev,size=${scaled},mode=1777`,
      "/run/mysqld": "rw,noexec,nosuid,nodev,size=16777216,mode=755",
    });

    const small = Hardening.createBody(
      { ...server, tmpfs: [], resources: { cpuMillis: 500, memoryBytes: 128 * MiB } },
      node,
    ).HostConfig;
    assert.strictEqual(small.ShmSize, 64 * MiB);
    assert.deepStrictEqual(small.Tmpfs, {
      "/tmp": "rw,exec,nosuid,nodev,size=67108864,mode=1777",
      "/run": "rw,noexec,nosuid,nodev,size=67108864,mode=1777",
      "/var/tmp": "rw,exec,nosuid,nodev,size=67108864,mode=1777",
    });

    const installer = Hardening.createBody(
      { ...server, kind: "installer", tmpfs: [] },
      node,
    ).HostConfig;
    assert.strictEqual(installer.ShmSize, scaled);
    assert.strictEqual(installer.Tmpfs["/tmp"], `rw,exec,nosuid,nodev,size=${scaled},mode=1777`);

    for (const workerSpec of [
      { ...server, kind: "helper" as const, tmpfs: [] },
      { ...server, kind: "gateway" as const, tmpfs: [] },
      { ...server, kind: "builder" as const, tmpfs: [] },
    ]) {
      const worker = Hardening.createBody(workerSpec, node).HostConfig;
      assert.strictEqual(worker.ShmSize, 64 * MiB);
      assert.deepStrictEqual(worker.Tmpfs, {
        "/tmp": "rw,noexec,nosuid,nodev,size=67108864,mode=1777",
        "/run": "rw,noexec,nosuid,nodev,size=67108864,mode=1777",
        "/var/tmp": "rw,noexec,nosuid,nodev,size=67108864,mode=1777",
      });
    }
  });

  it("mounts volumes with NoCopy and managed files read-only, never through Binds", () => {
    const host = Hardening.createBody(server, node).HostConfig;
    assert.deepStrictEqual(host.Mounts, [
      {
        Type: "volume",
        Source: "alloco.inst1.vol_1",
        Target: "/data",
        ReadOnly: false,
        VolumeOptions: { NoCopy: true },
      },
      {
        Type: "bind",
        Source: "/srv/alloco/files/unt_1/server.properties",
        Target: "/data/server.properties",
        ReadOnly: true,
      },
      { Type: "bind", Source: "/srv/shared", Target: "/shared", ReadOnly: true },
    ]);
    assert.isFalse("Binds" in host);
  });

  it("pins the bridge address and aliases, publishes ports and opens a console stdin", () => {
    const body = Hardening.createBody(server, node);
    assert.strictEqual(body.HostConfig.NetworkMode, "alloco.inst1.prj_1");
    assert.deepStrictEqual(body.NetworkingConfig, {
      EndpointsConfig: {
        "alloco.inst1.prj_1": { IPAMConfig: { IPv4Address: "10.88.1.10" }, Aliases: ["survival"] },
      },
    });
    assert.deepStrictEqual(body.ExposedPorts, { "25565/tcp": {} });
    assert.deepStrictEqual(body.HostConfig.PortBindings, {
      "25565/tcp": [{ HostIp: "0.0.0.0", HostPort: "25565" }],
    });
    assert.include(body, { OpenStdin: true, StdinOnce: false, AttachStdin: true, Tty: false });

    const dualStack = Hardening.createBody(
      {
        ...server,
        ports: [
          { containerPort: 25565, protocol: "tcp", hostIp: "0.0.0.0", hostPort: 25565 },
          { containerPort: 25565, protocol: "tcp", hostIp: "::", hostPort: 25565 },
          { containerPort: 19132, protocol: "udp", hostIp: "0.0.0.0", hostPort: 19132 },
          { containerPort: 19132, protocol: "udp", hostIp: "::", hostPort: 19132 },
        ],
      },
      node,
    );
    assert.deepStrictEqual(dualStack.ExposedPorts, { "25565/tcp": {}, "19132/udp": {} });
    assert.deepStrictEqual(dualStack.HostConfig.PortBindings, {
      "25565/tcp": [
        { HostIp: "0.0.0.0", HostPort: "25565" },
        { HostIp: "::", HostPort: "25565" },
      ],
      "19132/udp": [
        { HostIp: "0.0.0.0", HostPort: "19132" },
        { HostIp: "::", HostPort: "19132" },
      ],
    });

    const quiet = Hardening.createBody(
      { ...server, console: false, network: { mode: "none" } },
      node,
    );
    assert.include(quiet, { OpenStdin: false, AttachStdin: false, Tty: false });
    assert.strictEqual(quiet.HostConfig.NetworkMode, "none");
    assert.isUndefined(quiet.NetworkingConfig);
  });

  it("labels with installation, kind and spec hash, and restarts only the gateway", () => {
    const body = Hardening.createBody(server, node);
    assert.deepStrictEqual(body.Labels, {
      [Label.unit]: "unt_1",
      [Label.project]: "prj_1",
      [Label.installation]: "inst1",
      [Label.kind]: "server",
      [Label.spec]: Hardening.specHash(server),
    });
    assert.isTrue(carries(body.Labels, { [Label.installation]: "inst1" }));
    assert.isFalse(carries(body.Labels, { [Label.installation]: "other" }));
    assert.strictEqual(server.name, "alloco.inst1.unt_1");

    const gateway = Hardening.createBody({ ...server, kind: "gateway" }, node);
    assert.deepStrictEqual(gateway.HostConfig.RestartPolicy, { Name: "always" });
  });

  it("names every declared VOLUME no mount or tmpfs lands on exactly", () => {
    const declared = ["/data/", "/run/mysqld", "/tmp", "/var/log", "/data/plugins", "/srv/data/x"];
    assert.deepStrictEqual(Hardening.uncoveredVolumes(server, declared), [
      "/var/log",
      "/data/plugins",
      "/srv/data/x",
    ]);
    assert.deepStrictEqual(Hardening.uncoveredVolumes(server, []), []);
    assert.include(
      Hardening.uncoveredVolumesDetail("postgres:17", ["/var/lib/postgresql/data"]),
      "declares VOLUME /var/lib/postgresql/data, which no mount covers",
    );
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

  it("mounts an image whole and read-only, whatever the spec asks", () => {
    const seeding: ContainerCreateSpec = {
      ...server,
      kind: "helper",
      mounts: [
        { type: "volume", name: "alloco.inst1.vol_1", target: "/v" },
        { type: "image", source: "postgres@sha256:def", target: "/image" },
      ],
    };
    assert.deepStrictEqual(Hardening.createBody(seeding, node).HostConfig.Mounts, [
      {
        Type: "volume",
        Source: "alloco.inst1.vol_1",
        Target: "/v",
        ReadOnly: false,
        VolumeOptions: { NoCopy: true },
      },
      { Type: "image", Source: "postgres@sha256:def", Target: "/image", ReadOnly: true },
    ]);
  });

  it("turns IPv6 off inside a server that listens on IPv4 only, which makes it a new container", () => {
    const only: ContainerCreateSpec = { ...server, ipv4Only: true };
    assert.deepStrictEqual(Hardening.createBody(only, node).HostConfig.Sysctls, {
      "net.ipv4.ip_unprivileged_port_start": "0",
      "net.ipv6.conf.all.disable_ipv6": "1",
    });
    assert.notStrictEqual(Hardening.specHash(only), Hardening.specHash(server));
  });

  it("hashes specs by content, and secrets by version only", () => {
    const reordered: ContainerCreateSpec = {
      console: true,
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
      const body = Hardening.createBody(spec, node);
      assert.strictEqual(body.HostConfig.Init === true, kind === "server", kind);
      assert.strictEqual(Hardening.specHash(spec) === withoutInit[kind], kind !== "server", kind);
      assert.deepStrictEqual(
        body.Healthcheck,
        kind === "server" || kind === "gateway" ? undefined : { Test: ["NONE"] },
        kind,
      );
      const refusal = Hardening.hostNetworkRefusal({ kind, network: { mode: "host" } });
      assert.strictEqual(refusal === undefined, kind === "gateway", kind);
    }
    assert.isUndefined(Hardening.hostNetworkRefusal({ kind: "server", network: { mode: "none" } }));
  });

  // What the fake engine's records cannot show: they hold the neutral policy, where these never vary.
  it("runs every container kind unprivileged, every capability dropped first, on a read-only root", () => {
    for (const spec of [
      server,
      { ...server, kind: "helper", network: { mode: "none" } },
      { ...server, kind: "installer" },
      { ...server, kind: "builder" },
      { ...server, kind: "builder", userNamespaces: true },
      { ...server, kind: "gateway", network: { mode: "host" } },
    ] as const) {
      const body = Hardening.createBody(spec, node);
      assert.include(body, { Tty: false }, spec.kind);
      assert.include(body.HostConfig, { Privileged: false, ReadonlyRootfs: true }, spec.kind);
      assert.deepStrictEqual(body.HostConfig.CapDrop, ["ALL"], spec.kind);
    }
  });
});

describe("engine/Seccomp", () => {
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

  it("keeps Docker's default deny and allows no other quota or attribute path", () => {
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
