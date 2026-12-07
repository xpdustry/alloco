import { Ids } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as Environment from "#catalog/Environment.ts";

import {
  ALLOWED_CAPABILITIES,
  UnitSpec,
  cgroupFromProc,
  envValueOf,
  openEnv,
} from "./ContainerSpec.ts";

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
    assert.isTrue(decode(withCaps([...ALLOWED_CAPABILITIES]))._tag === "Success");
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

describe("lifecycle/ContainerSpec.cgroupFromProc", () => {
  it("takes the unified v2 path naming the container, and nothing else", () => {
    const id = "c0ffee";
    assert.deepStrictEqual(
      cgroupFromProc("/sys/fs/cgroup", `0::/system.slice/docker-${id}.scope\n`, id),
      Option.some(`/sys/fs/cgroup/system.slice/docker-${id}.scope`),
    );
    assert.isTrue(Option.isNone(cgroupFromProc("/sys/fs/cgroup", "0::/user.slice\n", id)));
    assert.isTrue(Option.isNone(cgroupFromProc("/sys/fs/cgroup", `4:memory:/docker/${id}\n`, id)));
    assert.isTrue(Option.isNone(cgroupFromProc("/sys/fs/cgroup", "", id)));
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
