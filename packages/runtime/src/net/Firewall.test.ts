import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import * as Firewall from "./Firewall.ts";
import * as Names from "./NetworkInterfaceNames.ts";
import * as Topology from "./Topology.ts";

const RED = Names.bridgeOf("test", "red");
const BLUE = Names.bridgeOf("test", "blue");
const A1 = Names.vethOf("test", "a1");
const B1 = Names.vethOf("test", "b1");
const OWN = `"${Names.bridgePrefixOf("test")}*"`;
const MARK = "meta mark set meta mark | 0x10000000";
const HOST_PORTS = [{ protocol: "tcp", port: 443 }] as const;

/** `red` has both families and publishes three ports, `blue` has IPv4 alone. */
const topology = Result.getOrThrow(
  Result.gen(function* () {
    const red = { key: "red", ipv4: "10.42.1.0/24", ipv6: "fd0a:42:0:1::/64" };
    const blue = { key: "blue", ipv4: "10.42.2.0/24", ipv6: null };
    const one = yield* Topology.addNetwork(Topology.empty, "test", red);
    const two = yield* Topology.addNetwork(one.topology, "test", blue);
    const a1 = yield* Topology.attach(two.topology, "test", {
      container: "a1",
      network: "red",
      name: "a1",
      ports: [
        { protocol: "udp", hostIp: "0.0.0.0", hostPort: 6567, containerPort: 6567 },
        { protocol: "tcp", hostIp: "192.0.2.1", hostPort: 8080, containerPort: 80 },
        { protocol: "tcp", hostIp: "::", hostPort: 8080, containerPort: 80 },
      ],
    });
    const b1 = yield* Topology.attach(a1.topology, "test", {
      container: "b1",
      network: "blue",
      name: "b1",
    });
    return b1.topology;
  }),
);
const { script } = Firewall.render({ installation: "test", hostPorts: HOST_PORTS, topology });

/** The lines of a set, a map or a chain. */
const body = (header: string, from = script) => {
  const lines = Arr.map(from.split("\n"), (line) => line.trim());
  const start = lines.indexOf(`${header} {`);
  assert.isAtLeast(start, 0, `${header} is missing`);
  return Arr.filter(lines.slice(start + 1, lines.indexOf("}", start)), (line) => line !== "");
};

const elements = (name: string) =>
  body(name)
    .find((line) => line.startsWith("elements"))
    ?.replace(/^elements = \{ | \}$/gu, "")
    .split(", ") ?? [];

describe("the policy", () => {
  it("allows forwarding within a bridge, never between two", () => {
    assert.deepStrictEqual(elements("set same_bridge"), [
      `"${RED}" . "${RED}"`,
      `"${BLUE}" . "${BLUE}"`,
    ]);
    assert.deepStrictEqual(body("chain forward"), [
      "type filter hook forward priority filter; policy accept;",
      `iifname ${OWN} tcp flags syn / syn,rst tcp option maxseg size set rt mtu`,
      `oifname ${OWN} tcp flags syn / syn,rst tcp option maxseg size set rt mtu`,
      `iifname ${OWN} goto from_container`,
      `oifname ${OWN} goto to_container`,
    ]);
    assert.deepStrictEqual(body("chain from_container"), [
      "iifname . oifname @same_bridge accept",
      "ct state established,related accept",
      "iifname . ip saddr @sources4 goto to_internet",
      "iifname . ip6 saddr @sources6 goto to_internet",
      "drop",
    ]);
    assert.deepStrictEqual(body("chain to_container"), [
      "ct state established,related accept",
      "ct status dnat accept",
      "drop",
    ]);
  });

  it("checks private destinations before it accepts the internet", () => {
    assert.deepStrictEqual(body("chain to_internet"), [
      `oifname ${OWN} ct status dnat accept`,
      `oifname ${OWN} drop`,
      "ip daddr { 0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8, 169.254.0.0/16, 172.16.0.0/12, 192.0.0.0/24, 192.168.0.0/16, 198.18.0.0/15, 224.0.0.0/3 } drop",
      "ip6 daddr { ::/127, ::ffff:0:0/96, 64:ff9b:1::/48, fc00::/7, fe80::/9, ff00::/8 } drop",
      "accept",
    ]);
  });

  it("opens only DNS, ping and the listed ports of the host to a container", () => {
    assert.deepStrictEqual(body("chain input"), [
      "type filter hook input priority filter; policy accept;",
      `iifname ${OWN} goto host_from_container`,
      'iifname != "lo" ip daddr @networks4 drop',
      'iifname != "lo" ip6 daddr @networks6 drop',
    ]);
    const always = [
      "ct state established,related accept",
      "ip daddr 127.0.0.0/8 drop",
      "iifname . ip daddr @gateways4 meta l4proto { tcp, udp } th dport 53 accept",
      "iifname . ip daddr @gateways4 icmp type echo-request accept",
      "iifname . ip6 daddr @gateways6 icmpv6 type echo-request accept",
      "icmpv6 type { nd-neighbor-solicit, nd-neighbor-advert } accept",
    ];
    assert.deepStrictEqual(body("chain host_from_container"), [
      ...always,
      "iifname . ip saddr @sources4 meta l4proto . th dport { tcp . 443 } accept",
      "iifname . ip6 saddr @sources6 meta l4proto . th dport { tcp . 443 } accept",
      "drop",
    ]);
    const closed = Firewall.render({ installation: "test", hostPorts: [], topology }).script;
    assert.deepStrictEqual(body("chain host_from_container", closed), [...always, "drop"]);
    assert.deepStrictEqual(elements("set gateways4"), [
      `"${RED}" . 10.42.1.1`,
      `"${BLUE}" . 10.42.2.1`,
    ]);
    assert.deepStrictEqual(elements("set gateways6"), [`"${RED}" . fd0a:42:0:1::1`]);
  });

  it("marks only packets from known sources, before the routing gate", () => {
    assert.deepStrictEqual(body("chain gate"), [
      "type filter hook prerouting priority mangle; policy accept;",
      `iifname . ip saddr @sources4 ${MARK}`,
      `iifname . ip6 saddr @sources6 ${MARK}`,
      `iifname ${OWN} ip6 saddr fe80::/10 icmpv6 type { nd-neighbor-solicit, nd-neighbor-advert } ${MARK}`,
    ]);
    assert.deepStrictEqual(body("chain gate_reverse_path"), [
      "type filter hook prerouting priority -90; policy accept;",
      `iifname != ${OWN} ip daddr @networks4 ${MARK}`,
    ]);
    assert.deepStrictEqual(elements("set sources4"), [
      `"${RED}" . 10.42.1.2`,
      `"${BLUE}" . 10.42.2.2`,
    ]);
    assert.deepStrictEqual(elements("set sources6"), [`"${RED}" . fd0a:42:0:1::2`]);
    assert.deepStrictEqual(elements("set networks4"), ["10.42.1.0/24", "10.42.2.0/24"]);
    assert.deepStrictEqual(elements("set networks6"), ["fd0a:42:0:1::/64"]);
  });

  it("hides container addresses from other networks", () => {
    assert.deepStrictEqual(body("chain outbound"), [
      "type nat hook postrouting priority srcnat; policy accept;",
      "ip saddr 10.42.1.0/24 ip daddr 10.42.1.0/24 ct status dnat masquerade",
      "ip6 saddr fd0a:42:0:1::/64 ip6 daddr fd0a:42:0:1::/64 ct status dnat masquerade",
      "ip saddr 10.42.2.0/24 ip daddr 10.42.2.0/24 ct status dnat masquerade",
      `ip saddr @networks4 oifname != ${OWN} masquerade`,
      `ip6 saddr @networks6 oifname != ${OWN} masquerade`,
      `ip saddr 127.0.0.0/8 oifname ${OWN} masquerade`,
    ]);
  });

  it("publishes each port on its family and address, of the host's own addresses alone", () => {
    assert.deepStrictEqual(elements("map published4"), ["udp . 6567 : 10.42.1.2 . 6567"]);
    assert.deepStrictEqual(elements("map bound4"), ["192.0.2.1 . tcp . 8080 : 10.42.1.2 . 80"]);
    assert.deepStrictEqual(elements("map published6"), ["tcp . 8080 : fd0a:42:0:1::2 . 80"]);
    assert.deepStrictEqual(elements("map bound6"), []);
    assert.deepStrictEqual(body("chain published"), [
      "iifname . ip daddr @gateways4 meta l4proto { tcp, udp } th dport 53 return",
      "ip6 daddr ::1 return",
      "fib daddr type != local return",
      "dnat ip to ip daddr . meta l4proto . th dport map @bound4",
      "dnat ip to meta l4proto . th dport map @published4",
      "dnat ip6 to ip6 daddr . meta l4proto . th dport map @bound6",
      "dnat ip6 to meta l4proto . th dport map @published6",
    ]);
    assert.deepStrictEqual(body("chain publish"), [
      "type nat hook prerouting priority dstnat; policy accept;",
      "meta l4proto { tcp, udp } jump published",
    ]);
    assert.deepStrictEqual(body("chain publish_from_host"), [
      "type nat hook output priority -100; policy accept;",
      "meta l4proto { tcp, udp } jump published",
    ]);
  });

  it("drops what a veth sends under another address", () => {
    const mac = "02:42:0a:2a:01:02";
    assert.deepStrictEqual(body(`chain ${A1}`), [
      `type filter hook ingress device "${A1}" priority -500; policy drop;`,
      `ether saddr != ${mac} drop`,
      `arp htype 1 arp ptype ip arp saddr ether ${mac} arp saddr ip 10.42.1.2 ${MARK} accept`,
      "ip saddr 10.42.1.2 accept",
      "icmpv6 type { nd-router-advert, nd-redirect } drop",
      "icmpv6 type nd-neighbor-advert @th,64,128 != 0xfd0a0042000000010000000000000002 @th,64,128 != 0xfe8000000000000000420afffe2a0102 drop",
      "ip6 saddr { fd0a:42:0:1::2, fe80::42:aff:fe2a:102 } accept",
      "ip6 saddr :: icmpv6 type { nd-neighbor-solicit, mld2-listener-report } accept",
    ]);
    assert.isFalse(body(`chain ${B1}`).some((line) => line.includes("ip6")));
  });

  it("decides for no other installation's bridges", () => {
    assert.isFalse(Names.bridgeOf("other", "red").startsWith(Names.bridgePrefixOf("test")));
    const patterns = Array.from(script.matchAll(/"ab-\w*\*"/gu), ([pattern]) => pattern);
    assert.deepStrictEqual(new Set(patterns), new Set([OWN]));
  });
});

it("replaces the source guards in place when a container goes", () => {
  const ruleset = { installation: "test", hostPorts: HOST_PORTS, topology };
  const { guards } = Firewall.render(ruleset);
  const without = { ...ruleset, topology: Topology.detach(topology, "b1") };
  const updated = Firewall.render(without, guards).script;
  assert.include(updated, `delete table ${Firewall.tablesOf("test")[1]}`);
  assert.include(updated, `device "${A1}"`);
  assert.notInclude(updated, `device "${B1}"`);
});

it.effect("updates in place, without a NAT chain leaving the kernel", () =>
  Effect.gen(function* () {
    const { topology } = yield* Effect.fromResult(
      Topology.addNetwork(Topology.empty, "test", { key: "red", ipv4: "10.42.1.0/24", ipv6: null }),
    );
    const web = { protocol: "tcp", hostIp: "0.0.0.0", hostPort: 80, containerPort: 80 } as const;
    const ruleset = (ports: ReadonlyArray<Topology.Publication>) =>
      Effect.map(
        Effect.fromResult(
          Topology.attach(topology, "test", { container: "a", network: "red", name: "a", ports }),
        ),
        (attached) => ({ installation: "test", hostPorts: [], topology: attached.topology }),
      );
    const before = yield* ruleset([web]);
    const after = yield* ruleset([]);
    const [inet, netdev] = Firewall.tablesOf("test");

    const { script: whole, guards } = Firewall.render(before);
    assert.include(whole, `delete table ${inet}`);
    assert.include(whole, `delete table ${netdev}`);
    const { script } = Firewall.render(after, guards);
    assert.notInclude(script, "delete");
    assert.notInclude(script, netdev);
    assert.include(script, `flush table ${inet}\n`);
    const declared = Array.from(script.matchAll(/^((?:set|map) \w+) \{$/gmu), ([, name]) => name);
    const flushed = Array.from(script.matchAll(/^flush (set|map) inet \w+ (\w+)$/gmu), (found) =>
      found.slice(1).join(" "),
    );
    assert.deepStrictEqual(flushed, declared);
  }),
);

/** As `nft -a list table ip filter` prints what `iptables` made. */
const hostTable = (chains: Readonly<Record<string, ReadonlyArray<string>>>) => {
  let handle = 0;
  const numbered = (text: string) => `${text} # handle ${(handle += 1)}`;
  const listed = Arr.map(Object.entries(chains), ([name, rules]) =>
    [numbered(`\tchain ${name} {`), ...rules.map((rule) => numbered(`\t\t${rule}`)), "\t}"].join(
      "\n",
    ),
  );
  return [numbered("table ip filter {"), ...listed, "}"].join("\n");
};

it("keeps its accepts first in the host's INPUT and last in its FORWARD", () => {
  const planOf = (chains: Parameters<typeof hostTable>[0]) =>
    Firewall.hostFilterPlan("ip", hostTable(chains));
  const from = 'iifname "ab-*" accept comment "alloco: from containers"';
  const to = 'oifname "ab-*" accept comment "alloco: to containers"';
  const added = Arr.map([from, to], (rule) => `add rule ip filter FORWARD ${rule}`);
  const removed = Arr.map([2, 3], (handle) => `delete rule ip filter FORWARD handle ${handle}`);
  const input =
    'insert rule ip filter INPUT iifname "ab-*" accept comment "alloco: decided by its own table"';
  const theirs = 'ip saddr 203.0.113.5 drop comment "alloco: block a scanner"';

  const plans = Arr.map(
    [
      { INPUT: ["jump nixos-fw"], FORWARD: ["jump DOCKER-USER"] },
      { FORWARD: ["jump DOCKER-USER", from, to] },
      { FORWARD: [from, to, "jump ufw-before-forward"] },
      { INPUT: [theirs], FORWARD: [theirs, from, to] },
      { FORWARD: [from, from] },
      {},
    ],
    planOf,
  );
  assert.deepStrictEqual(plans, [
    [input, ...added],
    [],
    [...removed, ...added],
    [input],
    [...removed, ...added],
    [],
  ]);
});

it("finds a host firewall that refuses every server, not one that refuses some packets", () => {
  const counted = "counter packets 7 bytes 420";
  const refuses = (chains: Parameters<typeof hostTable>[0]) =>
    Firewall.refusesForwarding(hostTable(chains));
  const blocking = [
    { FORWARD: [`${counted} reject with icmp type host-prohibited`] },
    { FORWARD: [`${counted} xt target "REJECT"`] },
    { FORWARD: [`comment "from iptables" ${counted} drop`] },
    {
      FORWARD: [`${counted} jump DOCKER-USER`, `${counted} jump ufw-reject-forward`],
      "DOCKER-USER": [`${counted} return`],
      "ufw-reject-forward": [`${counted} reject`],
    },
  ];
  const normal = [
    {},
    {
      FORWARD: [
        `ip saddr 203.0.113.5 ${counted} drop`,
        `iifname "eth1" ${counted} reject`,
        `${counted} jump DOCKER-USER`,
        'iifname "ab-*" accept comment "alloco: from containers"',
      ],
      "DOCKER-USER": [`${counted} return`, `${counted} drop`],
    },
    { FORWARD: [`${counted} accept`, `${counted} drop`] },
    { INPUT: [`${counted} drop`], FORWARD: [] },
  ];
  assert.deepStrictEqual(Arr.map(blocking, refuses), [true, true, true, true]);
  assert.deepStrictEqual(Arr.map(normal, refuses), [false, false, false, false]);
});
