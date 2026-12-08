import { assert, describe, it } from "@effect/vitest";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import * as AddressPool from "./AddressPool.ts";

const parsed = (text: string) => Result.getOrUndefined(AddressPool.parse(text));
const reason = (text: string) =>
  Result.match(AddressPool.parse(text), { onFailure: (why) => why, onSuccess: () => "" });

describe("catalog/AddressPool", () => {
  it("takes only a private IPv4 /16 network address", () => {
    assert.deepStrictEqual(parsed("10.42.0.0/16"), AddressPool.DEFAULT);
    assert.deepStrictEqual(parsed("172.31.0.0/16"), { a: 172, b: 31 });
    assert.deepStrictEqual(parsed("192.168.0.0/16"), { a: 192, b: 168 });
    for (const text of [
      "10.42.0.0",
      "10.42.0.0/24",
      "10.42.0.0/16/1",
      "10.042.0.0/16",
      "10.256.0.0/16",
      "",
    ]) {
      assert.include(reason(text), "is not an IPv4 /16", text);
    }
    assert.include(reason("10.42.7.0/16"), "is not a /16 network address: 10.42.0.0/16");
    for (const text of ["172.32.0.0/16", "100.64.0.0/16", "8.8.0.0/16", "192.169.0.0/16"]) {
      assert.include(reason(text), "is not private", text);
    }
  });

  it("keeps the default pool's ULA networks, and gives every other pool its own", () => {
    assert.strictEqual(AddressPool.format(AddressPool.DEFAULT), "10.42.0.0/16");
    assert.strictEqual(AddressPool.subnetOf(AddressPool.DEFAULT, 26), "10.42.26.0/24");
    assert.deepStrictEqual(Option.getOrUndefined(AddressPool.ipv6NetworkOf("10.42.26.0/24")), {
      subnet: "fd0a:42:0:1a::/64",
      gateway: "fd0a:42:0:1a::1",
    });
    assert.deepStrictEqual(Option.getOrUndefined(AddressPool.ipv6NetworkOf("10.43.26.0/24")), {
      subnet: "fd0a:42:1:1a::/64",
      gateway: "fd0a:42:1:1a::1",
    });
    assert.strictEqual(
      Option.getOrUndefined(AddressPool.ipv6NetworkOf("192.168.1.0/24"))?.subnet,
      "fd0a:42:ca82:1::/64",
    );
    assert.isTrue(Option.isNone(AddressPool.ipv6NetworkOf("10.42.1.0/25")));
  });

  it("walls the pool and every subnet an earlier pool gave out", () => {
    const pool = { a: 10, b: 43 };
    assert.deepStrictEqual(
      AddressPool.projectNetworks(pool, ["10.43.1.0/24", "10.42.7.0/24", "10.42.7.0/24"]),
      ["10.43.0.0/16", "fd0a:42:1::/48", "10.42.7.0/24", "fd0a:42:0:7::/64"],
    );
  });

  it("tells which IPv4 ranges share an address", () => {
    assert.isTrue(AddressPool.overlaps("10.42.0.0/16", "10.0.0.0/8"));
    assert.isTrue(AddressPool.overlaps("10.42.0.0/16", "10.42.200.0/24"));
    assert.isTrue(AddressPool.overlaps("10.42.0.0/16", "0.0.0.0/0"));
    assert.isFalse(AddressPool.overlaps("10.42.0.0/16", "10.43.0.0/16"));
    assert.isFalse(AddressPool.overlaps("10.42.0.0/16", "172.17.0.0/16"));
    assert.isFalse(AddressPool.overlaps("10.42.0.0/16", "fd00::/8"));
  });
});
