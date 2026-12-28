import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Result from "effect/Result";

import * as Firewall from "./Firewall.ts";
import * as Names from "./NetworkInterfaceNames.ts";
import * as Topology from "./Topology.ts";

const INSTALLATION = "test";
const RED = Names.bridgeOf(INSTALLATION, "red");
const BLUE = Names.bridgeOf(INSTALLATION, "blue");
const A1 = Names.vethOf(INSTALLATION, "a1");
const A2 = Names.vethOf(INSTALLATION, "a2");
const B1 = Names.vethOf(INSTALLATION, "b1");

const topology = Result.getOrThrow(
  Result.gen(function* () {
    const network = (from: Topology.Topology, key: string, ipv4: string, ipv6: string | null) =>
      Topology.addNetwork(from, INSTALLATION, { key, ipv4, ipv6 });
    const attach = (from: Topology.Topology, spec: Topology.EndpointSpec) =>
      Topology.attach(from, INSTALLATION, spec);
    const red = yield* network(Topology.empty, "red", "10.42.1.0/24", "fd0a:42:0:1::/64");
    const blue = yield* network(red.topology, "blue", "10.42.2.0/24", null);
    const a1 = yield* attach(blue.topology, {
      container: "a1",
      network: "red",
      name: "a1",
      egress: "internet",
      ports: [
        { protocol: "udp", hostIp: "0.0.0.0", hostPort: 6567, containerPort: 6567 },
        { protocol: "tcp", hostIp: "192.0.2.1", hostPort: 8080, containerPort: 80 },
        { protocol: "tcp", hostIp: "::", hostPort: 8080, containerPort: 80 },
      ],
    });
    const a2 = yield* attach(a1.topology, {
      container: "a2",
      network: "red",
      name: "a2",
      egress: "none",
    });
    const b1 = yield* attach(a2.topology, {
      container: "b1",
      network: "blue",
      name: "b1",
      egress: "internet",
    });
    return b1.topology;
  }),
);

const TABLE = Names.tableOf(INSTALLATION);
const OWN = `"${Names.bridgePrefixOf(INSTALLATION)}*"`;
const MARK = "meta mark set meta mark | 0x10000000";
const veths = new Set([A1, A2, B1]);
const render = (from: Topology.Topology, live: ReadonlySet<string> = veths) =>
  Firewall.render({
    topology: from,
    options: {
      installation: INSTALLATION,
      hostPorts: [{ protocol: "tcp", port: 443 }],
      veths: live,
    },
  }).text;
const script = render(topology);

const body = (header: string, from = script) => {
  const lines = Arr.map(from.split("\n"), (line) => line.trim());
  const start = lines.indexOf(`${header} {`);
  assert.isAtLeast(start, 0, `${header} is missing`);
  return lines.slice(start + 1, lines.indexOf("}", start));
};

const elements = (name: string) =>
  body(name)
    .find((line) => line.startsWith("elements"))
    ?.replace(/^elements = \{ | \}$/gu, "")
    .split(", ") ?? [];

describe("the script", () => {
  it("fingerprints listings only when both tables have the rendered generation", () => {
    const { markers } = Firewall.render({
      topology: Topology.empty,
      options: { installation: INSTALLATION, hostPorts: [], veths: new Set() },
    });
    const listings = markers.map((marker) => `return ${marker}`);
    const fingerprint = Firewall.verified(markers, listings);
    assert.isDefined(fingerprint);
    assert.isUndefined(Firewall.verified(markers, ["", ""]));
    assert.isUndefined(Firewall.verified(markers, listings.toReversed()));
    assert.notStrictEqual(Firewall.verified(markers, markers), fingerprint);
  });

  it("replaces both tables whole, whether or not they exist", () => {
    const lines = script.split("\n");
    for (const table of Firewall.tablesOf(INSTALLATION)) {
      const at = lines.indexOf(`table ${table}`);
      assert.deepStrictEqual(lines.slice(at, at + 3), [
        `table ${table}`,
        `delete table ${table}`,
        `table ${table} {`,
      ]);
    }
  });

  it("updates in place, without a chain leaving the kernel", () => {
    const options = { installation: INSTALLATION, hostPorts: [], veths };
    const next = {
      ...topology,
      endpoints: topology.endpoints.map((each) =>
        each.container === "a1" ? { ...each, ports: [] } : each,
      ),
    };
    const updated = Firewall.render({ topology: next, options }, { topology, options }).text;
    assert.notInclude(updated, "delete");
    assert.notInclude(updated, "netdev");
    assert.include(updated, `flush table inet ${TABLE}\n`);
    assert.include(updated, `\ntable inet ${TABLE} {\n`);
    const declared = Array.from(updated.matchAll(/^\t((?:set|map) \w+) \{$/gmu), ([, id]) => id);
    const flushed = Array.from(
      updated.matchAll(/^flush (set|map) inet alloco_\w+ (\w+)$/gmu),
      (found) => found.slice(1).join(" "),
    );
    assert.deepStrictEqual(flushed, declared);
    assert.deepStrictEqual(body("map published4", updated), [
      "type inet_proto . inet_service : ipv4_addr . inet_service",
    ]);
  });

  it("replaces the source guards when a container comes or goes", () => {
    const of = (live: ReadonlySet<string>) => ({
      topology,
      options: { installation: INSTALLATION, hostPorts: [], veths: live },
    });
    const updated = Firewall.render(of(new Set([A1, B1])), of(new Set([A1]))).text;
    assert.include(updated, `delete table netdev ${TABLE}`);
    assert.include(updated, `device "${B1}"`);
  });

  it("is complete without networks", () => {
    const empty = render(Topology.empty);
    assert.notInclude(empty, "elements = {  }");
    assert.include(body("chain host_from_container", empty), "drop");
  });

  it("declares each set with the type its rules look up", () => {
    const declared = Array.from(
      script.matchAll(/^\t(?:set|map) (\w+) \{\n\t\ttype (.+)$/gmu),
      (found) => found.slice(1),
    );
    const port = "inet_proto . inet_service";
    assert.deepStrictEqual(Object.fromEntries(declared), {
      same_bridge: "ifname . ifname",
      sources4: "ifname . ipv4_addr",
      sources6: "ifname . ipv6_addr",
      internet4: "ifname . ipv4_addr",
      internet6: "ifname . ipv6_addr",
      gateways4: "ifname . ipv4_addr",
      gateways6: "ifname . ipv6_addr",
      gateway_addresses4: "ipv4_addr",
      gateway_addresses6: "ipv6_addr",
      networks4: "ipv4_addr",
      private4: "ipv4_addr",
      private6: "ipv6_addr",
      host_ports: port,
      published4: `${port} : ipv4_addr . inet_service`,
      bound4: `ipv4_addr . ${port} : ipv4_addr . inet_service`,
      published6: `${port} : ipv6_addr . inet_service`,
      bound6: `ipv6_addr . ${port} : ipv6_addr . inet_service`,
    });
  });

  it("guards only veths that exist", () => {
    const without = render(topology, new Set([A1]));
    assert.include(without, `device "${A1}"`);
    assert.notInclude(without, `device "${A2}"`);
  });

  it("decides for no other installation's bridges", () => {
    const other = Names.bridgeOf("other", "red");
    const own = Names.bridgePrefixOf(INSTALLATION);
    assert.isFalse(other.startsWith(own));
    const patterns = new Set(Array.from(script.matchAll(/"(ab-\w*)\*"/gu), ([, prefix]) => prefix));
    assert.deepStrictEqual(patterns, new Set([own]));
  });

  it("leaves what the host forwards between its other interfaces to the host", () => {
    const own = `"${Names.bridgePrefixOf(INSTALLATION)}*"`;
    for (const rule of body("chain forward")) {
      if (!rule.startsWith("type filter")) assert.include(rule, `ifname ${own}`);
    }
  });
});

describe("the policy", () => {
  it("marks each container's own address as routable, on its own bridge", () => {
    assert.deepStrictEqual(elements("set sources4"), [
      `"${RED}" . 10.42.1.2`,
      `"${RED}" . 10.42.1.3`,
      `"${BLUE}" . 10.42.2.2`,
    ]);
    assert.deepStrictEqual(elements("set sources6"), [
      `"${RED}" . fd0a:42:0:1::2`,
      `"${RED}" . fd0a:42:0:1::3`,
    ]);
  });

  it("gives internet access only to containers that have it", () => {
    assert.deepStrictEqual(elements("set internet4"), [
      `"${RED}" . 10.42.1.2`,
      `"${BLUE}" . 10.42.2.2`,
    ]);
    assert.deepStrictEqual(elements("set internet6"), [`"${RED}" . fd0a:42:0:1::2`]);
    assert.deepStrictEqual(body("chain from_container"), [
      "iifname . oifname @same_bridge accept",
      "ct state established,related accept",
      "iifname . ip saddr @internet4 goto to_internet",
      "iifname . ip6 saddr @internet6 goto to_internet",
      "drop",
    ]);
  });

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
      "ip daddr @private4 drop",
      "ip6 daddr @private6 drop",
      "accept",
    ]);
    assert.deepStrictEqual(body("set private4").slice(0, 2), ["type ipv4_addr", "flags interval"]);
    assert.deepStrictEqual(elements("set private4"), [
      "0.0.0.0/8",
      "10.0.0.0/8",
      "100.64.0.0/10",
      "127.0.0.0/8",
      "169.254.0.0/16",
      "172.16.0.0/12",
      "192.0.0.0/24",
      "192.168.0.0/16",
      "198.18.0.0/15",
      "224.0.0.0/3",
    ]);
    assert.deepStrictEqual(body("set private6").slice(0, 2), ["type ipv6_addr", "flags interval"]);
    assert.deepStrictEqual(elements("set private6"), [
      "::/127",
      "::ffff:0:0/96",
      "64:ff9b:1::/48",
      "fc00::/7",
      "fe80::/9",
      "ff00::/8",
    ]);
  });

  it("opens only DNS, ping and the listed ports of the host to a container", () => {
    assert.deepStrictEqual(body("chain input"), [
      "type filter hook input priority filter; policy accept;",
      `iifname ${OWN} goto host_from_container`,
      'iifname != "lo" ip daddr @gateway_addresses4 drop',
      'iifname != "lo" ip6 daddr @gateway_addresses6 drop',
    ]);
    assert.deepStrictEqual(body("chain host_from_container"), [
      "ct state established,related accept",
      "ip daddr 127.0.0.0/8 drop",
      "iifname . ip daddr @gateways4 meta l4proto { tcp, udp } th dport 53 accept",
      "iifname . ip daddr @gateways4 icmp type echo-request accept",
      "iifname . ip6 daddr @gateways6 icmpv6 type echo-request accept",
      "icmpv6 type { nd-neighbor-solicit, nd-neighbor-advert } accept",
      "iifname . ip saddr @internet4 meta l4proto . th dport @host_ports accept",
      "iifname . ip6 saddr @internet6 meta l4proto . th dport @host_ports accept",
      "drop",
    ]);
    assert.deepStrictEqual(elements("set host_ports"), ["tcp . 443"]);
    assert.deepStrictEqual(elements("set gateways4"), [
      `"${RED}" . 10.42.1.1`,
      `"${BLUE}" . 10.42.2.1`,
    ]);
    assert.deepStrictEqual(elements("set gateways6"), [`"${RED}" . fd0a:42:0:1::1`]);
    assert.deepStrictEqual(elements("set gateway_addresses4"), ["10.42.1.1", "10.42.2.1"]);
    assert.deepStrictEqual(elements("set gateway_addresses6"), ["fd0a:42:0:1::1"]);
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
    assert.deepStrictEqual(body("set networks4").slice(0, 2), ["type ipv4_addr", "flags interval"]);
    assert.deepStrictEqual(elements("set networks4"), ["10.42.1.0/24", "10.42.2.0/24"]);
  });

  it("hides container addresses from other networks", () => {
    assert.deepStrictEqual(body("chain outbound"), [
      "type nat hook postrouting priority srcnat; policy accept;",
      "ip saddr 10.42.1.0/24 ip daddr 10.42.1.0/24 ct status dnat masquerade",
      `ip saddr 10.42.1.0/24 oifname != ${OWN} masquerade`,
      "ip6 saddr fd0a:42:0:1::/64 ip6 daddr fd0a:42:0:1::/64 ct status dnat masquerade",
      `ip6 saddr fd0a:42:0:1::/64 oifname != ${OWN} masquerade`,
      "ip saddr 10.42.2.0/24 ip daddr 10.42.2.0/24 ct status dnat masquerade",
      `ip saddr 10.42.2.0/24 oifname != ${OWN} masquerade`,
      `ip saddr 127.0.0.0/8 oifname ${OWN} masquerade`,
    ]);
  });

  it("publishes each port on its family and address", () => {
    assert.deepStrictEqual(elements("map published4"), ["udp . 6567 : 10.42.1.2 . 6567"]);
    assert.deepStrictEqual(elements("map bound4"), ["192.0.2.1 . tcp . 8080 : 10.42.1.2 . 80"]);
    assert.deepStrictEqual(elements("map published6"), ["tcp . 8080 : fd0a:42:0:1::2 . 80"]);
    assert.deepStrictEqual(elements("map bound6"), []);
  });

  it("redirects published ports of the host's own addresses, a specific address first", () => {
    assert.deepStrictEqual(body("chain publish"), [
      "type nat hook prerouting priority dstnat; policy accept;",
      "meta l4proto { tcp, udp } jump published",
    ]);
    assert.deepStrictEqual(body("chain publish_from_host"), [
      "type nat hook output priority -100; policy accept;",
      "meta l4proto { tcp, udp } jump published",
    ]);
    assert.deepStrictEqual(body("chain published"), [
      "iifname . ip daddr @gateways4 meta l4proto { tcp, udp } th dport 53 return",
      "ip6 daddr ::1 return",
      "fib daddr type != local return",
      "dnat ip to ip daddr . meta l4proto . th dport map @bound4",
      "dnat ip to meta l4proto . th dport map @published4",
      "dnat ip6 to ip6 daddr . meta l4proto . th dport map @bound6",
      "dnat ip6 to meta l4proto . th dport map @published6",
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
});

/** As `nft -a list table ip filter` prints what `iptables` made. */
const hostTable = (chains: Readonly<Record<string, ReadonlyArray<string>>>) => {
  let handle = 0;
  const numbered = (text: string) => `${text} # handle ${(handle += 1)}`;
  const listed = Object.entries(chains).map(([name, rules]) =>
    Arr.join(
      [
        numbered(`\tchain ${name} {`),
        ...(name === "FORWARD"
          ? ["\t\ttype filter hook forward priority filter; policy drop;"]
          : []),
        ...rules.map((rule) => numbered(`\t\t${rule}`)),
        "\t}",
      ],
      "\n",
    ),
  );
  return Arr.join([numbered("table ip filter {"), ...listed, "}"], "\n");
};
const COUNTED = "counter packets 0 bytes 0";
const FROM = 'iifname "ab-*" accept comment "alloco: from containers"';
const TO = 'oifname "ab-*" accept comment "alloco: to containers"';
const OURS = [FROM, TO];
const ADDED = OURS.map((rule) => `add rule ip filter FORWARD ${rule}`);

it("keeps its accepts first in the host's INPUT and last in its FORWARD", () => {
  const linesOf = (chains: Parameters<typeof hostTable>[0]) =>
    Firewall.hostFilterPlan("ip", hostTable(chains)).lines;
  const user = `${COUNTED} jump DOCKER-USER`;
  assert.deepStrictEqual(linesOf({ INPUT: [`${COUNTED} jump nixos-fw`], FORWARD: [user] }), [
    'insert rule ip filter INPUT iifname "ab-*" accept comment "alloco: decided by its own table"',
    ...ADDED,
  ]);
  assert.deepStrictEqual(linesOf({ FORWARD: [user, ...OURS] }), []);
  assert.deepStrictEqual(linesOf({ FORWARD: [...OURS, `${COUNTED} jump ufw-before-forward`] }), [
    "delete rule ip filter FORWARD handle 2",
    "delete rule ip filter FORWARD handle 3",
    ...ADDED,
  ]);
  const theirs = `ip saddr 203.0.113.5 ${COUNTED} drop comment "alloco: block a scanner"`;
  assert.deepStrictEqual(linesOf({ INPUT: [theirs], FORWARD: [theirs, ...OURS] }), [
    'insert rule ip filter INPUT iifname "ab-*" accept comment "alloco: decided by its own table"',
  ]);
  assert.deepStrictEqual(linesOf({ FORWARD: [FROM, FROM] }), [
    "delete rule ip filter FORWARD handle 2",
    "delete rule ip filter FORWARD handle 3",
    ...ADDED,
  ]);
  assert.deepStrictEqual(Firewall.hostFilterPlan("ip", ""), {
    lines: [],
    refusesForwarding: false,
  });
});

it("tells a host that refuses all forwarding from one that refuses some", () => {
  const refuses = (rules: ReadonlyArray<string>, others: Record<string, Array<string>> = {}) =>
    Firewall.hostFilterPlan("ip", hostTable({ FORWARD: rules, ...others })).refusesForwarding;
  const reject = `${COUNTED} reject with icmp host-prohibited`;
  const ufw = `${COUNTED} jump ufw-reject-forward`;
  assert.isTrue(refuses([`${COUNTED} jump DOCKER-USER`, reject, ...OURS]));
  assert.isTrue(refuses([...OURS, `${COUNTED} log prefix "refused: " level warn drop`]));
  assert.isTrue(refuses([ufw], { "ufw-reject-forward": [`${COUNTED} reject`] }));
  assert.isFalse(refuses([ufw], { "ufw-reject-forward": [] }));
  assert.isFalse(refuses([ufw], { "ufw-reject-forward": [`${COUNTED} return`, reject] }));
  const other = { other: [`ip saddr 192.0.2.2 ${COUNTED} accept`] };
  assert.isTrue(refuses([`${COUNTED} goto other`, ...OURS], other), "the policy drops the rest");
  assert.isFalse(refuses([`${COUNTED} jump other`, ...OURS], other));
  assert.isFalse(refuses([`ip saddr 192.0.2.2 ${COUNTED} drop`, ...OURS]));
});
