import * as Arr from "effect/Array";
import * as NetAddress from "effect/net/NetAddress";
import * as Result from "effect/Result";

import * as Names from "./NetworkInterfaceNames.ts";
import { ROUTABLE_MARK } from "./PolicyRouting.ts";
import * as Topology from "./Topology.ts";

export interface HostPort {
  readonly protocol: "tcp" | "udp";
  readonly port: number;
}

export interface Ruleset {
  readonly installation: string;
  /** Host ports that containers may reach, such as the gateway's 80 and 443. */
  readonly hostPorts: ReadonlyArray<HostPort>;
  /** Only with containers whose veth exists: kernels before 6.16 refuse a chain on a missing one. */
  readonly topology: Topology.Topology;
}

const MARK = `meta mark set meta mark | ${ROUTABLE_MARK}`;
const DNS = "meta l4proto { tcp, udp } th dport 53";

/** Destinations that are not public (RFC 6890): a container never routes to them. */
const PRIVATE4 =
  "0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8, 169.254.0.0/16, 172.16.0.0/12, 192.0.0.0/24, 192.168.0.0/16, 198.18.0.0/15, 224.0.0.0/3";
const PRIVATE6 = "::/127, ::ffff:0:0/96, 64:ff9b:1::/48, fc00::/7, fe80::/9, ff00::/8";

const elementsOf = (elements: ReadonlyArray<string>) =>
  elements.length === 0 ? "" : `elements = { ${elements.join(", ")} }`;

/** The sets and maps of one address family, by what `nft` calls them. */
const familySets = (
  { networks, endpoints }: Topology.Topology,
  digit: 4 | 6,
): ReadonlyArray<readonly [name: string, body: string]> => {
  const family = `ipv${digit}` as const;
  const address = `${family}_addr`;
  const bridges = new Map(Arr.map(networks, ({ key, bridge }) => [key, bridge]));
  const present = Arr.flatMap(endpoints, ({ [family]: ip, network, ports }) =>
    ip === null ? [] : [{ ip, ports, source: `"${bridges.get(network)}" . ${ip}` }],
  );
  const gateways = Arr.flatMap(networks, (network) => {
    const ip = Topology.gatewayOf(network)[family];
    return ip === null ? [] : [`"${network.bridge}" . ${ip}`];
  });
  const publications = (wildcard: boolean) =>
    Arr.flatMap(present, ({ ip, ports }) =>
      Arr.flatMap(ports, (port) => {
        const { protocol, hostIp, hostPort, containerPort } = port;
        if (Topology.familyOf(port) !== family || Topology.isWildcard(port) !== wildcard) return [];
        const at = wildcard ? "" : `${hostIp} . `;
        return [`${at}${protocol} . ${hostPort} : ${ip} . ${containerPort}`];
      }),
    );
  const port = "inet_proto . inet_service";
  const target = `${address} . inet_service`;
  const subnets = elementsOf(
    Arr.flatMap(networks, ({ subnet: { [family]: subnet } }) => (subnet === null ? [] : [subnet])),
  );
  return [
    [
      `set sources${digit}`,
      `type ifname . ${address}\n${elementsOf(Arr.map(present, ({ source }) => source))}`,
    ],
    [`set gateways${digit}`, `type ifname . ${address}\n${elementsOf(gateways)}`],
    [`set networks${digit}`, `type ${address}\nflags interval\n${subnets}`],
    [`map published${digit}`, `type ${port} : ${target}\n${elementsOf(publications(true))}`],
    [
      `map bound${digit}`,
      `type ${address} . ${port} : ${target}\n${elementsOf(publications(false))}`,
    ],
  ];
};

const setsOf = (topology: Topology.Topology) => [
  [
    "set same_bridge",
    `type ifname . ifname\n${elementsOf(Arr.map(topology.networks, ({ bridge }) => `"${bridge}" . "${bridge}"`))}`,
  ] as const,
  ...familySets(topology, 4),
  ...familySets(topology, 6),
];

/** Lets a container reach a published port of its own project by the host's address. */
const hairpin = ({ subnet: { ipv4, ipv6 } }: Topology.Network) =>
  [
    `ip saddr ${ipv4} ip daddr ${ipv4} ct status dnat masquerade`,
    ipv6 === null ? "" : `ip6 saddr ${ipv6} ip6 daddr ${ipv6} ct status dnat masquerade`,
  ].join("\n");

const chainsOf = ({ installation, hostPorts, topology }: Ruleset) => {
  const bridges = `"${Names.bridgePrefixOf(installation)}*"`;
  const open = Arr.map(hostPorts, ({ protocol, port }) => `${protocol} . ${port}`).join(", ");
  const openPorts = `meta l4proto . th dport { ${open} } accept`;
  // `rp_filter` looks up a packet to a container as if it came from the container's bridge, so it
  // meets the routing gate too: `gate_reverse_path` marks those, after NAT at -100.
  return `
chain gate {
  type filter hook prerouting priority mangle; policy accept;
  iifname . ip saddr @sources4 ${MARK}
  iifname . ip6 saddr @sources6 ${MARK}
  iifname ${bridges} ip6 saddr fe80::/10 icmpv6 type { nd-neighbor-solicit, nd-neighbor-advert } ${MARK}
}
chain gate_reverse_path {
  type filter hook prerouting priority -90; policy accept;
  iifname != ${bridges} ip daddr @networks4 ${MARK}
}
chain published {
  iifname . ip daddr @gateways4 ${DNS} return
  ip6 daddr ::1 return
  fib daddr type != local return
  dnat ip to ip daddr . meta l4proto . th dport map @bound4
  dnat ip to meta l4proto . th dport map @published4
  dnat ip6 to ip6 daddr . meta l4proto . th dport map @bound6
  dnat ip6 to meta l4proto . th dport map @published6
}
chain publish {
  type nat hook prerouting priority dstnat; policy accept;
  meta l4proto { tcp, udp } jump published
}
chain publish_from_host {
  type nat hook output priority -100; policy accept;
  meta l4proto { tcp, udp } jump published
}
chain outbound {
  type nat hook postrouting priority srcnat; policy accept;
  ${Arr.map(topology.networks, hairpin).join("\n")}
  ip saddr @networks4 oifname != ${bridges} masquerade
  ip6 saddr @networks6 oifname != ${bridges} masquerade
  ip saddr 127.0.0.0/8 oifname ${bridges} masquerade
}
chain host_from_container {
  ct state established,related accept
  ip daddr 127.0.0.0/8 drop
  iifname . ip daddr @gateways4 ${DNS} accept
  iifname . ip daddr @gateways4 icmp type echo-request accept
  iifname . ip6 daddr @gateways6 icmpv6 type echo-request accept
  icmpv6 type { nd-neighbor-solicit, nd-neighbor-advert } accept
  ${open === "" ? "" : `iifname . ip saddr @sources4 ${openPorts}`}
  ${open === "" ? "" : `iifname . ip6 saddr @sources6 ${openPorts}`}
  drop
}
chain input {
  type filter hook input priority filter; policy accept;
  iifname ${bridges} goto host_from_container
  iifname != "lo" ip daddr @networks4 drop
  iifname != "lo" ip6 daddr @networks6 drop
}
chain to_internet {
  oifname ${bridges} ct status dnat accept
  oifname ${bridges} drop
  ip daddr { ${PRIVATE4} } drop
  ip6 daddr { ${PRIVATE6} } drop
  accept
}
chain from_container {
  iifname . oifname @same_bridge accept
  ct state established,related accept
  iifname . ip saddr @sources4 goto to_internet
  iifname . ip6 saddr @sources6 goto to_internet
  drop
}
chain to_container {
  ct state established,related accept
  ct status dnat accept
  drop
}
chain forward {
  type filter hook forward priority filter; policy accept;
  iifname ${bridges} tcp flags syn / syn,rst tcp option maxseg size set rt mtu
  oifname ${bridges} tcp flags syn / syn,rst tcp option maxseg size set rt mtu
  iifname ${bridges} goto from_container
  oifname ${bridges} goto to_container
}`;
};

/** The address the kernel gives a container's MAC under `addrgenmode eui64` (RFC 4291). */
const linkLocalOf = (ipv4: string) => {
  const [a = "", b = "", c = "", d = ""] = Arr.map(ipv4.split("."), (byte) =>
    Number(byte).toString(16).padStart(2, "0"),
  );
  return NetAddress.formatIp(NetAddress.ipFromStringUnsafe(`fe80::42:${a}ff:fe${b}:${c}${d}`));
};

// `icmpv6 taddr` needs nftables 1.0.8 and Debian 12 has 1.0.6: the target starts 64 bits in.
const targetIsNot = (ipv6: string) => {
  const segments = NetAddress.ipv6ToSegments(Result.getOrThrow(NetAddress.ipv6FromString(ipv6)));
  const hex = Arr.map(segments, (segment) => segment.toString(16).padStart(4, "0"));
  return `@th,64,128 != 0x${hex.join("")}`;
};

const ipv6Sources = (ipv6: string, linkLocal: string) => `
  icmpv6 type { nd-router-advert, nd-redirect } drop
  icmpv6 type nd-neighbor-advert ${targetIsNot(ipv6)} ${targetIsNot(linkLocal)} drop
  ip6 saddr { ${ipv6}, ${linkLocal} } accept
  ip6 saddr :: icmpv6 type { nd-neighbor-solicit, mld2-listener-report } accept`;

/** Drops what a container sends under an address that is not its own. */
const sourceGuard = ({ veth, mac, ipv4, ipv6 }: Topology.Endpoint) => `
chain ${veth} {
  type filter hook ingress device "${veth}" priority -500; policy drop;
  ether saddr != ${mac} drop
  arp htype 1 arp ptype ip arp saddr ether ${mac} arp saddr ip ${ipv4} ${MARK} accept
  ip saddr ${ipv4} accept${ipv6 === null ? "" : ipv6Sources(ipv6, linkLocalOf(ipv4))}
}`;

export const tablesOf = (installation: string) => {
  const table = Names.tableOf(installation);
  return [`inet ${table}`, `netdev ${table}`] as const;
};

const replaced = (table: string, body: string) =>
  `table ${table}\ndelete table ${table}\ntable ${table} {\n${body}\n}\n`;

/**
 * The `nft` script for both tables. With the source guards of the previous script, the other table
 * is changed in place: a packet that comes between two registrations of a NAT chain would miss it.
 */
export const render = (ruleset: Ruleset, previousGuards?: string) => {
  const [inet, netdev] = tablesOf(ruleset.installation);
  const sets = setsOf(ruleset.topology);
  const declared = Arr.map(sets, ([name, body]) => `${name} {\n${body}\n}`).join("\n");
  const policy = `${declared}\n${chainsOf(ruleset)}`;
  const guards = Arr.map(ruleset.topology.endpoints, sourceGuard).join("\n");
  const flushes = Arr.map(sets, ([name]) => `flush ${name.replace(" ", ` ${inet} `)}\n`).join("");
  const script = Arr.join(
    [
      previousGuards === undefined
        ? replaced(inet, policy)
        : `flush table ${inet}\n${flushes}table ${inet} {\n${policy}\n}\n`,
      previousGuards === guards ? "" : replaced(netdev, guards),
    ],
    "",
  );
  return { script, guards };
};

/**
 * Accept rules for the iptables `filter` table that ufw and Docker leave with a `drop` policy: a
 * packet must pass every table on a hook, and each installation's own table decides for its bridges.
 * In `FORWARD` they stay last, so that a ban in `DOCKER-USER` or ufw also covers published ports.
 * In `INPUT` they come first: NixOS ends that chain by refusing the rest, containers' DNS included.
 */
const ANY_BRIDGE = `"${Names.BRIDGE_PREFIX}*"`;
const DECIDED = 'comment "alloco: decided by its own table"';
const FROM = 'comment "alloco: from containers"';
const TO = 'comment "alloco: to containers"';

interface HostRule {
  readonly text: string;
  readonly handle: string;
}

/** The rules by chain in what `nft -a list table` prints. */
const hostChainsOf = (listing: string) => {
  const chains = new Map<string, Array<HostRule>>();
  let rules: Array<HostRule> = [];
  for (const line of listing.split("\n")) {
    const chain = /^\s*chain (?<name>\S+) \{/u.exec(line)?.groups?.["name"];
    const rule = /^\s*(?<text>.+) # handle (?<handle>\d+)$/u.exec(line)?.groups;
    if (chain !== undefined) {
      rules = [];
      chains.set(chain, rules);
    } else if (rule !== undefined) {
      rules.push({ text: rule["text"] ?? "", handle: rule["handle"] ?? "" });
    }
  }
  return chains;
};

const isOurs = ({ text }: HostRule) =>
  [DECIDED, FROM, TO].some((comment) => text.endsWith(comment));

/** What to change in the host's own `filter` table, given what `nft -a list table` prints for it. */
export const hostFilterPlan = (table: "ip" | "ip6", listing: string): ReadonlyArray<string> => {
  const chains = hostChainsOf(listing);
  const input = chains.get("INPUT");
  const forward = chains.get("FORWARD");
  const accepted =
    input === undefined || input.some(isOurs)
      ? []
      : [`insert rule ${table} filter INPUT iifname ${ANY_BRIDGE} accept ${DECIDED}`];
  if (forward === undefined) return accepted;
  const ours = Arr.filter(forward, isOurs);
  const [from, to] = Arr.takeRight(forward, 2);
  const isInPlace =
    ours.length === 2 && from?.text.endsWith(FROM) === true && to?.text.endsWith(TO) === true;
  if (isInPlace) return accepted;
  return [
    ...accepted,
    ...Arr.map(ours, ({ handle }) => `delete rule ${table} filter FORWARD handle ${handle}`),
    `add rule ${table} filter FORWARD iifname ${ANY_BRIDGE} accept ${FROM}`,
    `add rule ${table} filter FORWARD oifname ${ANY_BRIDGE} accept ${TO}`,
  ];
};

/** A rule for every packet, as `nft` prints one that `iptables` or `nft` made. */
const UNCONDITIONAL =
  /^(?:comment "[^"]*" )?(?:counter packets \d+ bytes \d+ )?(?:(?<refuses>drop|reject(?: with .+)?|xt target "REJECT")|(?<ends>accept|return)|jump (?<target>\S+))(?: comment ".*")?$/u;

/**
 * Whether the `FORWARD` chain refuses everything before `hostFilterPlan`'s rules at its end, given
 * what `nft -a list table` prints. A policy to drop does not count: those rules come before it.
 */
export const refusesForwarding = (listing: string) => {
  const chains = hostChainsOf(listing);
  /** Undefined when the chain lets the one that jumped to it decide. */
  const refuses = (chain: string): boolean | undefined => {
    for (const { text } of chains.get(chain) ?? []) {
      const rule = UNCONDITIONAL.exec(text)?.groups;
      if (rule?.["refuses"] !== undefined) return true;
      if (rule?.["ends"] !== undefined) return rule["ends"] === "accept" ? false : undefined;
      const decided = rule?.["target"] === undefined ? undefined : refuses(rule["target"]);
      if (decided !== undefined) return decided;
    }
    return undefined;
  };
  return refuses("FORWARD") === true;
};
