import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Result from "effect/Result";

import * as Ipam from "./Ipam.ts";

const dual = Result.getOrThrow(Ipam.parse({ ipv4: "10.42.7.0/24", ipv6: "fd0a:42:0:7::/64" }));
const v4 = Result.getOrThrow(Ipam.parse({ ipv4: "10.42.7.0/24", ipv6: null }));
const all = Arr.map(Arr.range(2, 254), (host) => `10.42.7.${host}`);

const refusal = (address: string, taken: ReadonlyArray<string> = []) =>
  Result.match(Ipam.lease(dual, new Set(taken), address), {
    onFailure: (error) => (error._tag === "AddressRefused" ? error.reason : error._tag),
    onSuccess: ({ ipv4 }) => `leased ${ipv4}`,
  });

describe("subnets", () => {
  it.each([
    ["a /16", { ipv4: "10.42.0.0/16", ipv6: null }],
    ["a public network", { ipv4: "8.8.8.0/24", ipv6: null }],
    ["text", { ipv4: "ten", ipv6: null }],
    ["a public IPv6 network", { ipv4: "10.42.7.0/24", ipv6: "2001:db8::/64" }],
    ["an IPv6 /48", { ipv4: "10.42.7.0/24", ipv6: "fd0a:42::/48" }],
  ])("refuses %s", (_name, input) => {
    assert.isTrue(Result.isFailure(Ipam.parse(input)));
  });

  it("puts the gateway first in both families", () => {
    assert.deepStrictEqual(
      { ...Ipam.gatewayOf(dual) },
      { ipv4: "10.42.7.1", ipv6: "fd0a:42:0:7::1" },
    );
    assert.deepStrictEqual({ ...Ipam.gatewayOf(v4) }, { ipv4: "10.42.7.1", ipv6: null });
  });

  it("contains its own IPv4 addresses only", () => {
    assert.isTrue(Ipam.contains(dual, "10.42.7.200"));
    assert.isFalse(Ipam.contains(dual, "10.42.8.200"));
    assert.isFalse(Ipam.contains(dual, "fd0a:42:0:7::2"));
  });
});

describe("leases", () => {
  it("gives the lowest free address, and the same host number in both families", () => {
    const lease = Result.getOrThrow(Ipam.lease(dual, new Set(["10.42.7.2", "10.42.7.4"])));
    assert.deepStrictEqual(
      { ...lease },
      { ipv4: "10.42.7.3", ipv6: "fd0a:42:0:7::3", mac: "02:42:0a:2a:07:03" },
    );
  });

  it("fails once 2 to 254 are all in use, and gives the only one left", () => {
    assert.strictEqual(
      Result.getOrThrow(Result.flip(Ipam.lease(dual, new Set(all))))._tag,
      "SubnetExhausted",
    );
    const last = Ipam.lease(dual, new Set(Arr.dropRight(all, 1)));
    assert.strictEqual(Result.getOrThrow(last).ipv4, "10.42.7.254");
  });

  it("checks a requested address", () => {
    assert.strictEqual(refusal("10.42.7.9"), "leased 10.42.7.9");
    assert.strictEqual(refusal("10.42.7.9", ["10.42.7.9"]), "taken");
    assert.strictEqual(refusal("10.42.8.9"), "outside-subnet");
    assert.strictEqual(refusal("10.42.7.0"), "reserved");
    assert.strictEqual(refusal("10.42.7.1"), "reserved");
    assert.strictEqual(refusal("10.42.7.255"), "reserved");
  });

  it("derives the link-local address the kernel gives the MAC", () => {
    const { mac } = Result.getOrThrow(Ipam.lease(dual, new Set()));
    assert.strictEqual(Ipam.linkLocalOf(mac), "fe80::42:aff:fe2a:702");
  });
});
