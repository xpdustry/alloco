import { Ownership } from "@alloco/contract";
import { assert, it } from "@effect/vitest";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import * as OciSpec from "./containerd/OciSpec.ts";
import * as UserNamespace from "./containerd/UserNamespace.ts";
import * as Policy from "./ContainerPolicy.ts";
import type { ContainerCreateSpec } from "./EngineTypes.ts";
import { Label } from "./Labels.ts";
import * as Seccomp from "./Seccomp.ts";

const MiB = 1024 * 1024;
const server = {
  name: "alloco.inst1.unt_1",
  kind: "server",
  image: "web",
  user: { uid: Ownership.containerUid(1000), gid: Ownership.containerGid(1000) },
  env: { MODE: "easy", TOKEN: { secret: Redacted.make("hunter2"), version: "scv_1" } },
  resources: { cpuMillis: 1500, memoryBytes: 3072 * MiB },
  network: { mode: "bridge", network: "net" },
} satisfies ContainerCreateSpec;

it("never resolves a limit to 0 or -1, which the kernel and runc read as unlimited", () => {
  const limits = { cpuPeriodMicros: 100_000, swapBytes: 0 };
  assert.deepStrictEqual(Policy.limitsOf({ cpuMillis: 0, memoryBytes: -1, pidsLimit: 0 }), {
    ...limits,
    cpuQuotaMicros: 1000,
    memoryBytes: 6 * MiB,
    pids: 1,
  });
  assert.deepStrictEqual(
    Policy.limitsOf({ cpuMillis: 250, memoryBytes: 64 * MiB, pidsLimit: 1e6 }),
    {
      ...limits,
      cpuQuotaMicros: 25_000,
      memoryBytes: 64 * MiB,
      pids: 4096,
    },
  );
});

it("limits processes when nobody says how many", () => {
  assert.strictEqual(Policy.limitsOf({ cpuMillis: 250, memoryBytes: 64 * MiB }).pids, 512);
});

it("lets only the gateway on the host's network, and only a builder nest user namespaces", () => {
  const kinds = ["server", "helper", "gateway", "installer", "builder"] as const;
  const allowed = (rest: Omit<Parameters<typeof Policy.refusalOf>[0], "kind">) =>
    kinds.filter((kind) => Policy.refusalOf({ kind, ...rest }) === undefined);
  assert.deepStrictEqual(allowed({ network: { mode: "host" } }), ["gateway"]);
  assert.deepStrictEqual(allowed({ userNamespaces: true }), ["builder"]);
  assert.deepStrictEqual(allowed({ network: { mode: "none" } }), [...kinds]);
});

it("lets only servers and installers run programs from /tmp, sized by their memory", () => {
  const scratchOf = (kind: "server" | "installer" | "helper" | "gateway" | "builder") => {
    const { tmpfs, shmBytes } = Policy.resolve(
      { ...server, kind, tmpfs: [{ path: "/run/mysqld", sizeBytes: 16 * MiB }] },
      { installation: "test", lsm: "none" },
    );
    const sizes = tmpfs.map(({ path, exec, bytes }) => `${path} ${exec} ${bytes / MiB}`);
    return [...sizes, shmBytes / MiB];
  };
  const workload = ["/tmp true 768", "/run false 64", "/var/tmp true 768", "/run/mysqld false 16"];
  const other = ["/tmp false 64", "/run false 64", "/var/tmp false 64", "/run/mysqld false 16"];
  for (const kind of ["server", "installer"] as const) {
    assert.deepStrictEqual(scratchOf(kind), [...workload, 768]);
  }
  for (const kind of ["helper", "gateway", "builder"] as const) {
    assert.deepStrictEqual(scratchOf(kind), [...other, 64]);
  }
});

it("mounts managed files and images read-only, whatever the spec asks", () => {
  const { mounts } = Policy.resolve(
    {
      ...server,
      mounts: [
        { type: "volume", name: "vol_1", target: "/data" },
        { type: "file", source: "/srv/motd", target: "/data/motd" },
        { type: "folder", source: "/srv/shared", target: "/shared", readOnly: true },
        { type: "folder", source: "/srv/work", target: "/work" },
        { type: "image", source: "postgres", target: "/image" },
      ],
    },
    { installation: "test", lsm: "none" },
  );
  assert.deepStrictEqual(
    mounts.map(({ kind, target, readOnly }) => `${kind} ${target} ${readOnly}`),
    [
      "volume /data false",
      "bind /data/motd true",
      "bind /shared true",
      "bind /work false",
      "image /image true",
    ],
  );
});

it("makes a container again for a new secret or limit, and not for a new name", () => {
  const isSame = (changes: Partial<ContainerCreateSpec<"server">>) =>
    Policy.specHash({ ...server, ...changes }) === Policy.specHash(server);
  const token = (secret: string, version: string) => ({
    env: { MODE: "easy", TOKEN: { secret: Redacted.make(secret), version } },
  });
  assert.isTrue(isSame(token("other", "scv_1")));
  assert.isFalse(isSame(token("hunter2", "scv_2")));
  assert.isFalse(isSame({ ipv4Only: true }));
  assert.isFalse(isSame({ resources: { ...server.resources, cpuMillis: 1000 } }));
  assert.isTrue(isSame({ name: "renamed" }));
  const helper: ContainerCreateSpec = { ...server, kind: "helper" };
  assert.notStrictEqual(Policy.specHash({ ...helper, name: "other" }), Policy.specHash(helper));
  const labelled = (labels: Record<string, string>) => Policy.specHash({ ...server, labels });
  assert.strictEqual(labelled({ [Label.unitName]: "survival" }), labelled({}));
  assert.notStrictEqual(labelled({ [Label.unit]: "unt_2" }), labelled({}));
});

it("knows a declared VOLUME by its path alone, trailing slashes aside", () => {
  const found = ["/pg/data", "/data/", "/home", "/data/plugins", "/"].filter((path) =>
    Policy.declaresVolume(["/pg/data/", "/data"], path),
  );
  assert.deepStrictEqual(found, ["/pg/data", "/data/"]);
});

it("allows every ioctl request but the three that change quotas, which answer EPERM", () => {
  const { defaultAction, syscalls } = Seccomp.profileFor("amd64", []);
  assert.strictEqual(defaultAction, "SCMP_ACT_ERRNO");
  const isAllowed = ({ action }: { readonly action: string }) => action === "SCMP_ACT_ALLOW";
  const ioctls = syscalls.filter(({ names }) => names.includes("ioctl"));
  assert.isTrue(ioctls.every(({ args }) => args?.length === 1));
  const masks = ioctls.filter(isAllowed).map(({ args }) => args?.[0]?.value ?? 0);
  assert.strictEqual(
    masks.reduce((requests, mask) => requests + 2 ** 32 - mask, 0),
    2 ** 32 - 3,
  );
  const blocked = [0x40_1c_58_20, 0x40_08_66_02, 0x40_04_66_02];
  assert.deepStrictEqual(
    ioctls.filter((rule) => !isAllowed(rule)).map(({ args, errnoRet }) => [args, errnoRet]),
    blocked.map((valueTwo) => [
      [{ index: 1, value: 0xff_ff_ff_ff, valueTwo, op: "SCMP_CMP_MASKED_EQ" }],
      1,
    ]),
  );
  for (const request of blocked) {
    const admits = ioctls.filter(isAllowed).some(({ args }) => {
      const { value = 0, valueTwo } = args?.[0] ?? {};
      return (request & value) >>> 0 === valueTwo;
    });
    assert.isFalse(admits, String(request));
  }
});

it("allows no other way to change quotas, and a call behind a capability only with it", () => {
  const allowed = (capabilities: ReadonlyArray<string>) =>
    Seccomp.profileFor("arm64", capabilities).syscalls.flatMap(({ names, action }) =>
      action === "SCMP_ACT_ALLOW" ? names : [],
    );
  const bare = allowed([]);
  // The worker makes some of these itself, through bun:ffi.
  assert.includeMembers(bare, ["openat", "syncfs", "renameat2", "mknodat", "pipe2", "ptrace"]);
  const others = ["io_uring_setup", "io_uring_enter", "io_uring_register", "file_setattr"];
  for (const name of ["quotactl", "quotactl_fd", ...others, "arch_prctl", "chroot", "bpf"]) {
    assert.notInclude(bare, name);
  }
  assert.include(allowed(["CAP_SYS_CHROOT"]), "chroot");
  assert.notInclude(allowed(["CAP_SYS_ADMIN"]), "quotactl");
});

it("merges a command with the image's as Docker does", () => {
  const image = { Entrypoint: ["entry"], Cmd: ["cmd"] };
  const merged: ReadonlyArray<readonly [Parameters<typeof OciSpec.argsOf>[0], string]> = [
    [{}, "entry cmd"],
    [{ cmd: [] }, "entry cmd"],
    [{ cmd: ["own"] }, "entry own"],
    [{ entrypoint: [] }, "cmd"],
    [{ entrypoint: ["own"] }, "own"],
    [{ entrypoint: ["own"], cmd: ["too"] }, "own too"],
  ];
  for (const [own, args] of merged) assert.strictEqual(OciSpec.argsOf(own, image).join(" "), args);
  const env = OciSpec.mergeEnv("OPTS=-a=1", "OTHER=x=y", "OPTS=-b=2");
  assert.deepStrictEqual(env, ["OPTS=-b=2", "OTHER=x=y"]);
});

it("gives each container the lowest free range of host IDs", () => {
  const base = (slot: number) => UserNamespace.HostBase.make((28_672 + slot) * 65_536);
  const next = (...taken: ReadonlyArray<UserNamespace.HostBase>) =>
    Option.getOrNull(UserNamespace.free(taken));
  assert.strictEqual(next(), base(0));
  assert.strictEqual(next(base(2), base(0)), base(1));
  assert.isNull(next(...Array.from({ length: 4095 }, (_, slot) => base(slot))));
});
