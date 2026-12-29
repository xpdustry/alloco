import { Catalog, Ids } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as Environment from "#catalog/Environment.ts";
import { UnitSpec } from "#catalog/UnitRows.ts";

import { openEnv } from "./ContainerSpec.ts";

const decode = Schema.decodeUnknownExit(UnitSpec);

describe("units/UnitSpec", () => {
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

describe("units/ContainerSpec.envValueOf", () => {
  const first = Ids.SecretVersionId.make("scv_00000000000000000000000001");
  const opened = (password: string, version = first) =>
    new Map([[version, Redacted.make(password)]]);
  const secret = (version = first): Environment.Value => ({ kind: "secret", version });

  it("leaves out a secret that was not opened", () => {
    const env = [
      { key: "PLAIN", value: { kind: "value", value: "a" } as const },
      { key: "PASSWORD", value: secret() },
    ];
    const result = openEnv(env, new Map());
    assert.deepStrictEqual(
      Result.map(result, (opened) => Object.keys(opened)),
      Result.succeed(["PLAIN"]),
    );
  });

  it("refuses the variables once they are too long together with their secrets opened", () => {
    const long = opened("p".repeat(40 * 1024));
    const many = Arr.makeBy(30, (index) => ({ key: `K${index}`, value: secret() }));
    assert.deepStrictEqual(
      openEnv(many, long),
      Result.fail(
        `The variables and fixed values are more than ${Environment.MAX_SERVER_ENV_CHARS} characters together once their secrets are opened.`,
      ),
    );
    assert.isTrue(Result.isSuccess(openEnv(many.slice(0, 2), long)));
  });
});
