import { assert, describe, it } from "@effect/vitest";
import * as Result from "effect/Result";

import * as Topology from "./Topology.ts";

const INSTALLATION = "test";

const web = (hostPort: number, hostIp = "0.0.0.0"): Topology.Publication => ({
  protocol: "tcp",
  hostIp,
  hostPort,
  containerPort: 8080,
});

const spec = (
  container: string,
  extra: Partial<Topology.EndpointSpec> = {},
): Topology.EndpointSpec => ({
  container,
  network: "red",
  name: container,
  egress: "internet",
  ...extra,
});

const network = (topology: Topology.Topology, key: string, ipv4: string, ipv6: string | null) =>
  Topology.addNetwork(topology, INSTALLATION, { key, ipv4, ipv6 });

const attach = (topology: Topology.Topology, endpoint: Topology.EndpointSpec) =>
  Topology.attach(topology, INSTALLATION, endpoint, null);

const red = Result.getOrThrow(network(Topology.empty, "red", "10.42.1.0/24", null)).topology;
const occupied = Result.getOrThrow(attach(red, spec("a1", { ports: [web(80)] }))).topology;
const pair = Result.getOrThrow(attach(occupied, spec("a2"))).topology;

const failure = <A, E extends { readonly _tag: string }>(result: Result.Result<A, E>) =>
  Result.match(result, { onFailure: (error) => error._tag, onSuccess: () => "accepted" });

describe("networks", () => {
  it("keeps projects on subnets that do not overlap", () => {
    assert.strictEqual(failure(network(red, "blue", "10.42.1.0/24", null)), "SubnetTaken");
    assert.strictEqual(failure(network(red, "blue", "10.42.2.0/24", null)), "accepted");
  });

  it("changes the subnet only while no container uses it", () => {
    const moved = Result.getOrThrow(network(red, "red", "10.42.9.0/24", null));
    assert.strictEqual(moved.topology.networks.length, 1);
    assert.strictEqual(failure(network(occupied, "red", "10.42.9.0/24", null)), "NetworkInUse");
    const later = Result.getOrThrow(network(occupied, "red", "10.42.1.0/24", "fd0a:42:0:1::/64"));
    assert.isNull(later.value.subnet.ipv6);
    assert.strictEqual(failure(Topology.removeNetwork(occupied, "red")), "NetworkInUse");
  });
});

describe("endpoints", () => {
  it("replaces the endpoint of a container that returns, and reuses its address", () => {
    const again = Result.getOrThrow(attach(pair, spec("a1", { ports: [web(80)] })));
    assert.strictEqual(again.topology.endpoints.length, 2);
    assert.strictEqual(again.value.endpoint.ipv4, "10.42.1.2");
  });

  it("refuses a port that is taken, within one container or by another", () => {
    const with80 = (ports: ReadonlyArray<Topology.Publication>) =>
      failure(attach(occupied, spec("a2", { ports })));
    assert.strictEqual(with80([web(80)]), "PortTaken");
    assert.strictEqual(with80([web(80, "192.0.2.1")]), "PortTaken");
    assert.strictEqual(with80([{ ...web(80), protocol: "udp" }]), "accepted");
    assert.strictEqual(with80([web(81), web(81)]), "PortTaken");
    assert.strictEqual(with80([web(81, "192.0.2.1"), web(81, "192.0.2.2")]), "accepted");
  });

  it("recognises one IPv6 address in every spelling", () => {
    const dual = Result.getOrThrow(
      Result.gen(function* () {
        const { topology } = yield* network(
          Topology.empty,
          "red",
          "10.42.1.0/24",
          "fd0a:42:0:1::/64",
        );
        const first = yield* attach(topology, spec("a1", { ports: [web(80, "2001:DB8:0:0::1")] }));
        return first.topology;
      }),
    );
    const on = (hostIp: string) => failure(attach(dual, spec("a2", { ports: [web(80, hostIp)] })));
    assert.strictEqual(on("2001:db8::1"), "PortTaken");
    assert.strictEqual(on("2001:db8:0::0:1"), "PortTaken");
    assert.strictEqual(on("0:0:0:0:0:0:0:0"), "PortTaken");
    assert.strictEqual(on("2001:db8::2"), "accepted");
    const [port] = Topology.endpointOf(dual, "a1")?.ports ?? [];
    assert.strictEqual(port?.hostIp, "2001:db8::1");
  });

  it("keeps a detached container's address until its removal is done", () => {
    const { topology, value } = Topology.detach(pair, "a1");
    const next = (from: Topology.Topology) =>
      Result.getOrThrow(attach(from, spec("a3"))).value.endpoint.ipv4;
    assert.strictEqual(next(topology), "10.42.1.4");
    assert.isDefined(value);
    assert.strictEqual(next(Topology.discarded(topology, value)), "10.42.1.2");
  });

  it("reserves a pending removal's IPv6 address across an IPv4 subnet replacement", () => {
    const first = Result.getOrThrow(
      Result.gen(function* () {
        const { topology } = yield* network(
          Topology.empty,
          "red",
          "10.42.1.0/24",
          "fd0a:42:0:1::/64",
        );
        return (yield* attach(topology, spec("a1"))).topology;
      }),
    );
    const { topology: detached, value: removal } = Topology.detach(first, "a1");
    const replaced = Result.getOrThrow(
      network(detached, "red", "10.42.9.0/24", "fd0a:42:0:1::/64"),
    ).topology;
    const leased = Result.getOrThrow(attach(replaced, spec("a2"))).value.endpoint;
    assert.strictEqual(leased.ipv6, "fd0a:42:0:1::3");
    assert.isDefined(removal);
    const afterCleanup = Result.getOrThrow(
      attach(Topology.discarded(replaced, removal), spec("a3")),
    ).value.endpoint;
    assert.strictEqual(afterCleanup.ipv6, "fd0a:42:0:1::2");
  });

  it("refuses text that would reach the ruleset as anything but an address and a port", () => {
    const publish = (port: Topology.Publication) => failure(Topology.publish(pair, "a2", [port]));
    assert.strictEqual(publish(web(81, "0.0.0.0 } accept")), "InvalidNetwork");
    assert.strictEqual(publish(web(0)), "InvalidNetwork");
    assert.strictEqual(publish(web(65_536)), "InvalidNetwork");
  });

  it("moves a port from one container to the other in one topology", () => {
    assert.strictEqual(failure(Topology.publish(pair, "a2", [web(80)])), "PortTaken");
    const { topology } = Result.getOrThrow(Topology.publish(pair, "a2", [web(80)], "a1"));
    assert.deepStrictEqual(Topology.endpointOf(topology, "a1")?.ports, []);
    assert.deepStrictEqual(Topology.endpointOf(topology, "a2")?.ports, [web(80)]);
  });
});
