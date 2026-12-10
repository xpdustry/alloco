import { Catalog, Ids, Ownership } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as Environment from "#catalog/Environment.ts";
import * as Hardening from "#engine/Hardening.ts";

import { build, type SpecInputs, UnitSpec, envValueOf, openEnv } from "./ContainerSpec.ts";

const decode = Schema.decodeUnknownExit(UnitSpec);

const withTmpfsMode = (mode: number) => ({
  image: "mariadb:11",
  user: { uid: 999, gid: 999 },
  tmpfs: [{ path: "/run/mysqld", sizeBytes: 16_777_216, mode }],
});

describe("lifecycle/ContainerSpec.UnitSpec", () => {
  it("takes a tmpfs mode up to the sticky bit", () => {
    for (const mode of [0, 0o700, 0o755, 0o1777]) {
      assert.isTrue(decode(withTmpfsMode(mode))._tag === "Success", mode.toString(8));
    }
  });

  it("refuses setgid, setuid and anything past them", () => {
    for (const mode of [0o2000, 0o2775, 0o4755, 4096, -1, 0.5]) {
      assert.isTrue(decode(withTmpfsMode(mode))._tag === "Failure", String(mode));
    }
  });

  it("adds back only the allowlisted capabilities, never one that reaches past the container", () => {
    const withCaps = (capAdd: ReadonlyArray<string>) => ({
      image: "itzg/minecraft-server:java21",
      user: { uid: 1000, gid: 1000 },
      capAdd,
    });
    assert.isTrue(decode(withCaps([...Catalog.UNIT_CAPABILITIES]))._tag === "Success");
    assert.isTrue(decode(withCaps([]))._tag === "Success");
    const dangerous = [
      "SYS_ADMIN",
      "NET_ADMIN",
      "SYS_PTRACE",
      "SYS_MODULE",
      "DAC_READ_SEARCH",
      "SYS_RAWIO",
      "ALL",
      "CAP_SYS_ADMIN",
      "net_bind_service",
    ];
    for (const cap of dangerous) {
      assert.isTrue(decode(withCaps(["NET_BIND_SERVICE", cap]))._tag === "Failure", cap);
    }
  });
});

describe("lifecycle/ContainerSpec.envValueOf", () => {
  const first = Ids.SecretVersionId.make("scv_00000000000000000000000001");
  const second = Ids.SecretVersionId.make("scv_00000000000000000000000002");
  const opened = (password: string, version = first) =>
    new Map([[version, Redacted.make(password)]]);
  const secret = (version = first): Environment.Value => ({ kind: "secret", version });
  const secretOf = (value: ReturnType<typeof envValueOf>) =>
    typeof value === "object" ? value : assert.fail("expected a secret");

  it("keeps a value as written and a secret under its own version", () => {
    assert.strictEqual(
      envValueOf({ kind: "value", value: "pg://${{db.PORT}}" }, new Map()),
      "pg://${{db.PORT}}",
    );
    const lone = secretOf(envValueOf(secret(), opened("hunter2")));
    assert.strictEqual(Redacted.value(lone.secret), "hunter2");
    assert.strictEqual(lone.version, first);
    assert.strictEqual(secretOf(envValueOf(secret(second), opened("x", second))).version, second);
  });

  it("leaves out a secret that was not opened", () => {
    assert.isUndefined(envValueOf(secret(), new Map()));
    assert.isUndefined(envValueOf(secret(second), opened("hunter2")));
  });

  it("refuses the variables once they are too long together with their secrets opened", () => {
    const long = opened("p".repeat(40 * 1024));
    const many = Arr.makeBy(30, (index) => ({ key: `K${index}`, value: secret() }));
    assert.deepStrictEqual(
      openEnv(many, long),
      Result.fail(
        `The variables are more than ${Environment.MAX_SERVER_ENV_CHARS} characters together once their secrets are opened.`,
      ),
    );
    assert.isTrue(Result.isSuccess(openEnv(many.slice(0, 2), long)));
  });
});

describe("lifecycle/ContainerSpec.build", () => {
  const inputsWith = (cpuPins: Catalog.CpuPins | null): SpecInputs => ({
    unit: {
      facts: {
        unitId: Ids.UnitId.make("unt_00000000000000000000000001"),
        projectId: Ids.ProjectId.make("prj_00000000000000000000000001"),
        organisationId: Ids.OrgId.make("org_00000000000000000000000001"),
        desiredSpecId: null,
        appliedSpecId: null,
        appliedContainerId: null,
      },
      name: "survival",
      projectName: "mc",
      organisationName: "friends",
      bridgeIp: "10.80.0.2",
      subnet: "10.80.0.0/24",
      limits: { cpuMillis: 2000, memoryMiB: 4096, pidsLimit: 512 },
      cpuPins,
    },
    specId: Ids.SpecId.make("spc_00000000000000000000000001"),
    specHash: "",
    imageDigest: "sha256:0000",
    spec: {
      image: "itzg/minecraft-server:java21",
      user: { uid: Ownership.containerUid(1000), gid: Ownership.containerGid(1000) },
    },
    mounts: [],
    ports: [],
    variables: [],
    environment: { own: [], project: [] },
  });
  const built = (cpuPins: Catalog.CpuPins | null) =>
    build(inputsWith(cpuPins), { installation: "inst1", managed: [], env: {} });
  const node: Hardening.NodeContext = { installation: "inst1", lsm: "apparmor" };

  it("pins the container to its cores as a cpulist, beside its CPU quota", () => {
    const body = Hardening.createBody(built([0, 1, 4, 5, 6, 7]), node);
    assert.strictEqual(body.HostConfig.CpusetCpus, "0-1,4-7");
    assert.strictEqual(body.HostConfig.CpuQuota, 200_000);
    assert.strictEqual(body.HostConfig.CpuPeriod, 100_000);
  });

  it("leaves an unpinned container's spec, and so its hash, as before pinning existed", () => {
    const unpinned = built(null);
    assert.isFalse("cpusetCpus" in unpinned);
    assert.isUndefined(Hardening.createBody(unpinned, node).HostConfig.CpusetCpus);
  });

  it("recreates a container whose pins changed: they are in its spec hash", () => {
    const hashes = Arr.map([null, [0, 1], [0, 2], [0, 1, 2]] as const, (pins) =>
      Hardening.specHash(built(pins)),
    );
    assert.strictEqual(new Set(hashes).size, hashes.length);
  });
});
