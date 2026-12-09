/**
 * Which IP addresses a domain check sends DNS questions to. A zone's delegation says where its
 * nameservers are, so whoever holds a zone chooses those addresses: a check asks one only when it
 * is a globally routable unicast address, never one inside the node, its networks, or a reserved
 * range. The recursive resolvers are the node admin's own choice and may be private.
 */
import * as NodeNet from "node:net";

import * as Arr from "effect/Array";

type Subnet = readonly [network: string, prefix: number];

/** IANA IPv4 Special-Purpose Address Registry: the blocks that are not globally reachable. */
const RESERVED_V4: ReadonlyArray<Subnet> = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];

/** RFC 4291 §2.4: every global unicast address IANA has allocated lies in `2000::/3`. */
const GLOBAL_V6: Subnet = ["2000::", 3];
/** RFC 6052 §2.1: the well-known prefix a NAT64 translates to the IPv4 address in the last 32 bits. */
const NAT64: Subnet = ["64:ff9b::", 96];

/** IANA IPv6 Special-Purpose Address Registry: the blocks of `2000::/3` that are not globally reachable. */
const RESERVED_V6: ReadonlyArray<Subnet> = [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["3fff::", 20],
];

const UNSPECIFIED: ReadonlyArray<string> = ["0.0.0.0", "::"];
const MULTICAST_V4: Subnet = ["224.0.0.0", 4];
const MULTICAST_V6: Subnet = ["ff00::", 8];
const BROADCAST = "255.255.255.255";

const MAPPED = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/u;

const hextets = (network: string) => {
  const [a = 0, b = 0, c = 0, d = 0] = Arr.map(network.split("."), Number);
  return `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
};

/**
 * RFC 3056 §2: a 6to4 address is `2002:` then the IPv4 address its packets are tunnelled to, so the
 * prefix that embeds a reserved IPv4 block is as unreachable as the block.
 */
const sixToFour = ([network, prefix]: Subnet): Subnet => [
  `2002:${hextets(network)}::`,
  16 + prefix,
];

const translated = ([network, prefix]: Subnet): Subnet => [`64:ff9b::${network}`, 96 + prefix];

const listOf = (v4: ReadonlyArray<Subnet>, v6: ReadonlyArray<Subnet>) => {
  const list = new NodeNet.BlockList();
  for (const [network, prefix] of v4) list.addSubnet(network, prefix, "ipv4");
  for (const [network, prefix] of v6) list.addSubnet(network, prefix, "ipv6");
  return list;
};

const reserved = listOf(RESERVED_V4, [
  ...RESERVED_V6,
  ...Arr.map(RESERVED_V4, sixToFour),
  ...Arr.map(RESERVED_V4, translated),
]);
const routable = listOf([], [GLOBAL_V6, NAT64]);
const multicast = listOf([MULTICAST_V4], [MULTICAST_V6]);

interface Parsed {
  readonly family: "ipv4" | "ipv6";
  readonly address: string;
}

/**
 * `address` as the kernel reads it: lowercase, zeros compressed, and an IPv4-mapped IPv6 address
 * (RFC 4291 §2.5.5.2, which a dual-stack socket sends as IPv4) as the IPv4 address it is.
 */
const parse = (address: string): Parsed | undefined => {
  const family = NodeNet.isIP(address);
  if (family === 0) return undefined;
  if (family === 4) return { family: "ipv4", address };
  const canonical = new NodeNet.SocketAddress({ address, family: "ipv6" }).address;
  const mapped = MAPPED.exec(canonical)?.[1];
  return mapped === undefined
    ? { family: "ipv6", address: canonical }
    : { family: "ipv4", address: mapped };
};

/** The canonical spelling of `address` when it is a globally routable unicast address. */
export const publicAddress = (address: string): string | undefined => {
  const parsed = parse(address);
  if (parsed === undefined || reserved.check(parsed.address, parsed.family)) return undefined;
  return parsed.family === "ipv4" || routable.check(parsed.address, "ipv6")
    ? parsed.address
    : undefined;
};

/** Why `address` cannot be a recursive resolver, if it cannot: any address a server may listen on can. */
export const resolverProblem = (address: string): string | undefined => {
  const parsed = parse(address);
  if (parsed === undefined) return "is not an IP address";
  if (UNSPECIFIED.includes(parsed.address)) return "is the unspecified address";
  if (parsed.address === BROADCAST) return "is the broadcast address";
  return multicast.check(parsed.address, parsed.family) ? "is a multicast address" : undefined;
};
