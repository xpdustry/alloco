import { assert, it } from "@effect/vitest";
import * as Result from "effect/Result";

import * as Topology from "./Topology.ts";

const RED = { key: "red", ipv4: "10.42.1.0/24", ipv6: "fd0a:42:0:1::/64" };
const add = (topology: Topology.Topology, spec: Partial<Topology.NetworkSpec>) =>
  Topology.addNetwork(topology, "test", { ...RED, ...spec });
const attach = (topology: Topology.Topology, spec: Partial<Topology.EndpointSpec>) =>
  Topology.attach(topology, "test", { container: "a", network: "red", name: "a", ...spec });

const port = (hostPort: number, hostIp = "0.0.0.0"): Topology.Publication => ({
  protocol: "tcp",
  hostIp,
  hostPort,
  containerPort: 8080,
});

const { topology: red } = Result.getOrThrow(add(Topology.empty, {}));
const { topology: used } = Result.getOrThrow(
  attach(red, { ports: [port(80), port(81, "2001:DB8:0:0::1")] }),
);

const refusal = <A, E extends { readonly message: string }>(result: Result.Result<A, E>) =>
  Result.match(result, { onFailure: ({ message }) => message, onSuccess: () => "accepted" });

it.each([
  ["a /16", { ipv4: "10.42.0.0/16" }, "not a private /24"],
  ["a public network", { ipv4: "8.8.8.0/24" }, "not a private /24"],
  ["text", { ipv4: "10.42.1.0/24 }" }, "not a private /24"],
  ["a public IPv6 network", { ipv6: "2001:db8::/64" }, "not a unique local /64"],
  ["another project's subnet", { key: "blue" }, "overlaps network red"],
  ["another subnet while it has containers", { ipv4: "10.42.9.0/24" }, "still has containers: a"],
  ["the IPv6 it has, dropped while it has containers", { ipv6: null }, "accepted"],
])("a network asks for %s", (_name, spec, expected) => {
  assert.include(refusal(add(used, spec)), expected);
});

it("gives the lowest free address, the same in both families, and keeps a requested one", () => {
  const { endpoint } = Result.getOrThrow(attach(used, { container: "b" }));
  assert.include(endpoint, {
    ipv4: "10.42.1.3",
    ipv6: "fd0a:42:0:1::3",
    mac: "02:42:0a:2a:01:03",
  });
  const { endpoint: asked } = Result.getOrThrow(attach(used, { ipv4: "10.42.1.254" }));
  assert.include(asked, { ipv4: "10.42.1.254", ipv6: "fd0a:42:0:1::fe" });
  const { endpoint: again, topology } = Result.getOrThrow(attach(used, {}));
  assert.strictEqual(again.ipv4, "10.42.1.2");
  assert.strictEqual(topology.endpoints.length, 1);
});

it.each<[string, Partial<Topology.EndpointSpec>, string]>([
  ["a taken address", { ipv4: "10.42.1.2" }, "is taken"],
  ["the gateway's address", { ipv4: "10.42.1.1" }, "reserved"],
  ["an address of another network", { ipv4: "10.42.2.2" }, "outside 10.42.1.0/24"],
  ["a network that does not exist", { network: "blue" }, "does not exist"],
  ["a taken port", { ports: [port(80)] }, "is used by container a"],
  ["a taken port on one address", { ports: [port(80, "192.0.2.1")] }, "is used by container a"],
  ["its other protocol", { ports: [{ ...port(80), protocol: "udp" }] }, "accepted"],
  ["a taken IPv6 port in another spelling", { ports: [port(81, "2001:db8::1")] }, "container a"],
  ["another address of a taken port", { ports: [port(81, "2001:db8::2")] }, "accepted"],
  ["one port twice", { ports: [port(90), port(90)] }, "is used by container b"],
  ["a rule for an address", { ports: [port(91, "0.0.0.0 } accept")] }, "are not valid"],
  ["port 0", { ports: [port(0)] }, "are not valid"],
])("a container asks for %s", (_name, spec, expected) => {
  assert.include(refusal(attach(used, { container: "b", ...spec })), expected);
});
