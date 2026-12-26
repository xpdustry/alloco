import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import * as Arr from "effect/Array";
import * as Equal from "effect/Equal";
import * as NetAddress from "effect/net/NetAddress";
import * as Result from "effect/Result";

import * as Ipam from "./Ipam.ts";
import * as Names from "./NetworkInterfaceNames.ts";
import { ROUTABLE_MARK } from "./PolicyRouting.ts";
import * as Topology from "./Topology.ts";

export interface HostPort {
  readonly protocol: "tcp" | "udp";
  readonly port: number;
}

export interface RulesetOptions {
  readonly installation: string;
  /** Host ports that containers with internet access may reach, such as the gateway's 80 and 443. */
  readonly hostPorts: ReadonlyArray<HostPort>;
  /** The host veths that exist. Kernels before 6.16 refuse a chain on a missing device. */
  readonly veths: ReadonlySet<string>;
}

const ANY_BRIDGE = `"${Names.BRIDGE_PREFIX}*"`;
const bridgesOf = (installation: string) => `"${Names.bridgePrefixOf(installation)}*"`;
const MARK = `meta mark set meta mark | ${ROUTABLE_MARK}`;
const DNS = "meta l4proto { tcp, udp } th dport 53";

/** Destinations that are not public (RFC 6890): a container never routes to them. */
const PRIVATE4 = [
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
];
const PRIVATE6 = ["::/127", "::ffff:0:0/96", "64:ff9b:1::/48", "fc00::/7", "fe80::/9", "ff00::/8"];

const indent = (lines: ReadonlyArray<string>) => Arr.map(lines, (line) => `\t${line}`);

const block = (header: string, lines: ReadonlyArray<string>) => [
  `${header} {`,
  ...indent(lines),
  "}",
];

interface Collection {
  readonly id: string;
  readonly lines: ReadonlyArray<string>;
}

const collection = (
  kind: "set" | "map",
  name: string,
  type: string,
  elements: ReadonlyArray<string>,
  flags: ReadonlyArray<string> = [],
): Collection => ({
  id: `${kind} ${name}`,
  lines: block(`${kind} ${name}`, [
    `type ${type}`,
    ...flags,
    ...(elements.length === 0 ? [] : [`elements = { ${Arr.join(elements, ", ")} }`]),
  ]),
});

const base = (type: string, hook: string, priority: string) =>
  `type ${type} hook ${hook} priority ${priority}; policy accept;`;

interface Placed extends Topology.Endpoint {
  readonly bridge: string;
}

const placed = (topology: Topology.Topology): ReadonlyArray<Placed> =>
  Arr.flatMap(topology.endpoints, (endpoint) => {
    const network = Topology.networkOf(topology, endpoint.network);
    return network === undefined ? [] : [{ ...endpoint, bridge: network.bridge }];
  });

const sourcesOf = (endpoints: ReadonlyArray<Placed>, family: "ipv4" | "ipv6") =>
  Arr.flatMap(endpoints, (endpoint) => {
    const address = endpoint[family];
    return address === null ? [] : [`"${endpoint.bridge}" . ${address}`];
  });

const publicationsOf = (
  endpoints: ReadonlyArray<Placed>,
  family: "ipv4" | "ipv6",
  wildcard: boolean,
) =>
  Arr.flatMap(endpoints, (endpoint) =>
    Arr.flatMap(endpoint.ports, (port) => {
      const target = endpoint[family];
      if (
        target === null ||
        Topology.familyOf(port) !== family ||
        Topology.isWildcard(port) !== wildcard
      ) {
        return [];
      }
      const at = wildcard ? "" : `${port.hostIp} . `;
      return [`${at}${port.protocol} . ${port.hostPort} : ${target} . ${port.containerPort}`];
    }),
  );

const collections = (
  topology: Topology.Topology,
  options: RulesetOptions,
): ReadonlyArray<Collection> => {
  const endpoints = placed(topology);
  const online = Arr.filter(endpoints, (endpoint) => endpoint.egress === "internet");
  const gateways = Arr.map(topology.networks, (network) => ({
    bridge: network.bridge,
    ...Ipam.gatewayOf(network.subnet),
  }));
  const six = Arr.flatMap(gateways, ({ bridge, ipv6 }) =>
    ipv6 === null ? [] : [{ bridge, address: ipv6 }],
  );
  const at = "inet_proto . inet_service";
  return [
    collection(
      "set",
      "same_bridge",
      "ifname . ifname",
      Arr.map(topology.networks, ({ bridge }) => `"${bridge}" . "${bridge}"`),
    ),
    collection("set", "sources4", "ifname . ipv4_addr", sourcesOf(endpoints, "ipv4")),
    collection("set", "sources6", "ifname . ipv6_addr", sourcesOf(endpoints, "ipv6")),
    collection("set", "internet4", "ifname . ipv4_addr", sourcesOf(online, "ipv4")),
    collection("set", "internet6", "ifname . ipv6_addr", sourcesOf(online, "ipv6")),
    collection(
      "set",
      "gateways4",
      "ifname . ipv4_addr",
      Arr.map(gateways, ({ bridge, ipv4 }) => `"${bridge}" . ${ipv4}`),
    ),
    collection(
      "set",
      "gateways6",
      "ifname . ipv6_addr",
      Arr.map(six, ({ bridge, address }) => `"${bridge}" . ${address}`),
    ),
    collection(
      "set",
      "gateway_addresses4",
      "ipv4_addr",
      Arr.map(gateways, ({ ipv4 }) => ipv4),
    ),
    collection(
      "set",
      "gateway_addresses6",
      "ipv6_addr",
      Arr.map(six, ({ address }) => address),
    ),
    collection(
      "set",
      "networks4",
      "ipv4_addr",
      Arr.map(topology.networks, ({ subnet }) => subnet.ipv4),
      ["flags interval"],
    ),
    collection("set", "private4", "ipv4_addr", PRIVATE4, ["flags interval"]),
    collection("set", "private6", "ipv6_addr", PRIVATE6, ["flags interval"]),
    collection(
      "set",
      "host_ports",
      at,
      Arr.map(options.hostPorts, ({ protocol, port }) => `${protocol} . ${port}`),
    ),
    collection(
      "map",
      "published4",
      `${at} : ipv4_addr . inet_service`,
      publicationsOf(endpoints, "ipv4", true),
    ),
    collection(
      "map",
      "bound4",
      `ipv4_addr . ${at} : ipv4_addr . inet_service`,
      publicationsOf(endpoints, "ipv4", false),
    ),
    collection(
      "map",
      "published6",
      `${at} : ipv6_addr . inet_service`,
      publicationsOf(endpoints, "ipv6", true),
    ),
    collection(
      "map",
      "bound6",
      `ipv6_addr . ${at} : ipv6_addr . inet_service`,
      publicationsOf(endpoints, "ipv6", false),
    ),
  ];
};

const outboundOf = ({ subnet }: Topology.Network, bridges: string) =>
  Arr.flatMap(
    [
      { family: "ip", network: subnet.ipv4 },
      { family: "ip6", network: subnet.ipv6 },
    ],
    ({ family, network }) =>
      network === null
        ? []
        : [
            `${family} saddr ${network} ${family} daddr ${network} ct status dnat masquerade`,
            `${family} saddr ${network} oifname != ${bridges} masquerade`,
          ],
  );

const chains = (topology: Topology.Topology, bridges: string) =>
  Arr.flatten([
    block("chain gate", [
      base("filter", "prerouting", "mangle"),
      `iifname . ip saddr @sources4 ${MARK}`,
      `iifname . ip6 saddr @sources6 ${MARK}`,
      `iifname ${bridges} ip6 saddr fe80::/10 icmpv6 type { nd-neighbor-solicit, nd-neighbor-advert } ${MARK}`,
    ]),
    // The kernel's reverse path check (`rp_filter`) looks up a packet to a container as if it came
    // from the container's bridge, so it meets the routing gate too. NAT, at -100, comes first.
    block("chain gate_reverse_path", [
      base("filter", "prerouting", "-90"),
      `iifname != ${bridges} ip daddr @networks4 ${MARK}`,
    ]),
    block("chain published", [
      `iifname . ip daddr @gateways4 ${DNS} return`,
      "ip6 daddr ::1 return",
      "fib daddr type != local return",
      "dnat ip to ip daddr . meta l4proto . th dport map @bound4",
      "dnat ip to meta l4proto . th dport map @published4",
      "dnat ip6 to ip6 daddr . meta l4proto . th dport map @bound6",
      "dnat ip6 to meta l4proto . th dport map @published6",
    ]),
    block("chain publish", [
      base("nat", "prerouting", "dstnat"),
      "meta l4proto { tcp, udp } jump published",
    ]),
    block("chain publish_from_host", [
      base("nat", "output", "-100"),
      "meta l4proto { tcp, udp } jump published",
    ]),
    block("chain outbound", [
      base("nat", "postrouting", "srcnat"),
      ...Arr.flatMap(topology.networks, (network) => outboundOf(network, bridges)),
      `ip saddr 127.0.0.0/8 oifname ${bridges} masquerade`,
    ]),
    block("chain host_from_container", [
      "ct state established,related accept",
      "ip daddr 127.0.0.0/8 drop",
      `iifname . ip daddr @gateways4 ${DNS} accept`,
      "iifname . ip daddr @gateways4 icmp type echo-request accept",
      "iifname . ip6 daddr @gateways6 icmpv6 type echo-request accept",
      "icmpv6 type { nd-neighbor-solicit, nd-neighbor-advert } accept",
      "iifname . ip saddr @internet4 meta l4proto . th dport @host_ports accept",
      "iifname . ip6 saddr @internet6 meta l4proto . th dport @host_ports accept",
      "drop",
    ]),
    block("chain input", [
      base("filter", "input", "filter"),
      `iifname ${bridges} goto host_from_container`,
      'iifname != "lo" ip daddr @gateway_addresses4 drop',
      'iifname != "lo" ip6 daddr @gateway_addresses6 drop',
    ]),
    block("chain to_internet", [
      `oifname ${bridges} ct status dnat accept`,
      `oifname ${bridges} drop`,
      "ip daddr @private4 drop",
      "ip6 daddr @private6 drop",
      "accept",
    ]),
    block("chain from_container", [
      "iifname . oifname @same_bridge accept",
      "ct state established,related accept",
      "iifname . ip saddr @internet4 goto to_internet",
      "iifname . ip6 saddr @internet6 goto to_internet",
      "drop",
    ]),
    block("chain to_container", [
      "ct state established,related accept",
      "ct status dnat accept",
      "drop",
    ]),
    block("chain forward", [
      base("filter", "forward", "filter"),
      ...Arr.map(
        ["iifname", "oifname"],
        (side) => `${side} ${bridges} tcp flags syn / syn,rst tcp option maxseg size set rt mtu`,
      ),
      `iifname ${bridges} goto from_container`,
      `oifname ${bridges} goto to_container`,
    ]),
  ]);

const hexOf = (address: Ipam.Ipv6) => {
  const segments = NetAddress.ipv6ToSegments(Result.getOrThrow(NetAddress.ipv6FromString(address)));
  return `0x${Arr.join(
    Arr.map(segments, (segment) => segment.toString(16).padStart(4, "0")),
    "",
  )}`;
};

// `icmpv6 taddr` needs nftables 1.0.8 and Debian 12 has 1.0.6: the target starts 64 bits in.
const targetIsNot = (address: Ipam.Ipv6) => `@th,64,128 != ${hexOf(address)}`;

const ipv6Sources = (address: Ipam.Ipv6, mac: Ipam.Mac) => {
  const local = Ipam.linkLocalOf(mac);
  return [
    "icmpv6 type { nd-router-advert, nd-redirect } drop",
    `icmpv6 type nd-neighbor-advert ${targetIsNot(address)} ${targetIsNot(local)} drop`,
    `ip6 saddr { ${address}, ${local} } accept`,
    "ip6 saddr :: icmpv6 type { nd-neighbor-solicit, mld2-listener-report } accept",
  ];
};

const sourceGuard = (endpoint: Topology.Endpoint) =>
  block(`chain ${endpoint.veth}`, [
    `type filter hook ingress device "${endpoint.veth}" priority -500; policy drop;`,
    `ether saddr != ${endpoint.mac} drop`,
    `arp htype 1 arp ptype ip arp saddr ether ${endpoint.mac} arp saddr ip ${endpoint.ipv4} ${MARK} accept`,
    `ip saddr ${endpoint.ipv4} accept`,
    ...(endpoint.ipv6 === null ? [] : ipv6Sources(endpoint.ipv6, endpoint.mac)),
  ]);

const replaced = (table: string, lines: ReadonlyArray<string>) => [
  `table ${table}`,
  `delete table ${table}`,
  ...block(`table ${table}`, lines),
];

const inetOf = (installation: string) => `inet ${Names.tableOf(installation)}`;
const netdevOf = (installation: string) => `netdev ${Names.tableOf(installation)}`;
export const tablesOf = (installation: string) => [inetOf(installation), netdevOf(installation)];

const script = (lines: ReadonlyArray<string>) => `${Arr.join(lines, "\n")}\n`;

export interface Applied {
  readonly topology: Topology.Topology;
  readonly options: RulesetOptions;
}

const guards = (topology: Topology.Topology, { veths }: RulesetOptions) =>
  Arr.flatMap(topology.endpoints, (endpoint) =>
    veths.has(endpoint.veth) ? sourceGuard(endpoint) : [],
  );

// A table flush preserves the chains. Its rules, including this marker, go away.
const marked = (lines: ReadonlyArray<string>) => {
  const marker = `comment "alloco-${Crypto.sha256Hex(script(lines))}"`;
  return { marker, lines: [...lines, ...block("chain generation", [`return ${marker}`])] };
};

/** Updates inet chains in place so a packet cannot miss NAT between two registrations. */
export const render = (to: Applied, from?: Applied) => {
  const { installation } = to.options;
  const inet = inetOf(installation);
  const sets = collections(to.topology, to.options);
  const rules = marked([
    ...Arr.flatMap(sets, ({ lines }) => lines),
    ...chains(to.topology, bridgesOf(installation)),
  ]);
  const after = guards(to.topology, to.options);
  const sources = marked(after);
  const keep = from !== undefined && Equal.equals(guards(from.topology, from.options), after);
  const text = script([
    ...(from === undefined
      ? replaced(inet, rules.lines)
      : [
          `flush table ${inet}`,
          ...Arr.map(sets, ({ id }) => `flush ${id.replace(" ", ` ${inet} `)}`),
          ...block(`table ${inet}`, rules.lines),
        ]),
    ...(keep ? [] : replaced(netdevOf(installation), sources.lines)),
  ]);
  return { text, markers: [rules.marker, sources.marker] };
};

export const verified = (markers: ReadonlyArray<string>, listings: ReadonlyArray<string>) =>
  markers.every((marker, i) => listings[i]?.includes(marker) === true)
    ? Crypto.sha256Hex(script(listings))
    : undefined;

/**
 * Accept rules for the iptables `filter` table that ufw and Docker leave with a `drop` policy: a
 * packet must pass every table on a hook, and each installation's own table decides for its bridges.
 * In `FORWARD` they stay last, so that a ban in `DOCKER-USER` or ufw also covers published ports.
 * In `INPUT` they come first: NixOS ends that chain by refusing the rest, containers' DNS included.
 */
const HOST_RULES = {
  INPUT: [`iifname ${ANY_BRIDGE} accept comment "alloco: decided by its own table"`],
  FORWARD: [
    `iifname ${ANY_BRIDGE} accept comment "alloco: from containers"`,
    `oifname ${ANY_BRIDGE} accept comment "alloco: to containers"`,
  ],
} as const;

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

const commentOf = (text: string) => /comment "(?<comment>[^"]*)"$/u.exec(text)?.groups?.["comment"];
const HOST_COMMENTS = new Set(
  Arr.map([...HOST_RULES.INPUT, ...HOST_RULES.FORWARD], (rule) => commentOf(rule)),
);
const isOurs = ({ text }: HostRule) => {
  const comment = commentOf(text);
  return comment !== undefined && HOST_COMMENTS.has(comment);
};

const UNCONDITIONAL =
  /^(?:counter packets \d+ bytes \d+ )?(?:log(?: prefix "[^"]*")?(?: level \w+)? )?(?:(?<refuses>drop|reject(?: with .+)?|xt target "REJECT")|(?<ends>accept|return)|(?<branch>jump|goto) (?<target>\S+))(?: comment ".*")?$/u;

/**
 * What a chain does with a packet that none of its conditional rules match. `left` skips the rest
 * of the chain, as `return` does, and `goto` when its target does not decide.
 */
const fateIn = (
  chains: ReadonlyMap<string, ReadonlyArray<HostRule>>,
  chain: string,
): "refused" | "accepted" | "left" | "passed" => {
  for (const rule of chains.get(chain) ?? []) {
    const found = isOurs(rule) ? undefined : UNCONDITIONAL.exec(rule.text)?.groups;
    if (found?.["refuses"] !== undefined) return "refused";
    if (found?.["ends"] !== undefined) return found["ends"] === "accept" ? "accepted" : "left";
    if (found?.["target"] === undefined) continue;
    const fate = fateIn(chains, found["target"]);
    if (fate === "refused" || fate === "accepted") return fate;
    if (found["branch"] === "goto") return "left";
  }
  return "passed";
};

/**
 * What to change in the host's own `filter` table, given what `nft -a list table` prints for it,
 * and whether that table refuses all container traffic before alloco's rules.
 */
export const hostFilterPlan = (table: "ip" | "ip6", listing: string) => {
  const chains = hostChainsOf(listing);
  const input = chains.get("INPUT");
  const forward = chains.get("FORWARD");
  const lines: Array<string> = [];
  if (input !== undefined && !Arr.some(input, isOurs)) {
    lines.push(...Arr.map(HOST_RULES.INPUT, (rule) => `insert rule ${table} filter INPUT ${rule}`));
  }
  if (forward !== undefined) {
    const last = Arr.takeRight(forward, HOST_RULES.FORWARD.length);
    const ours = Arr.filter(forward, isOurs);
    const inPlace =
      ours.length === last.length &&
      Arr.every(HOST_RULES.FORWARD, (rule, index) => {
        const placed = last[index];
        return placed !== undefined && commentOf(placed.text) === commentOf(rule);
      });
    if (!inPlace) {
      lines.push(
        ...Arr.map(ours, ({ handle }) => `delete rule ${table} filter FORWARD handle ${handle}`),
        ...Arr.map(HOST_RULES.FORWARD, (rule) => `add rule ${table} filter FORWARD ${rule}`),
      );
    }
  }
  const fate = fateIn(chains, "FORWARD");
  const isDropped = /hook forward .*policy drop;/u.test(listing);
  return { lines, refusesForwarding: fate === "refused" || (fate === "left" && isDropped) };
};
