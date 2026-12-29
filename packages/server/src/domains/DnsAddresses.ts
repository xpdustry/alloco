/** Which IP addresses are out on the internet, and not inside the node or its networks. */
import * as NodeNet from "node:net";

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
/** The same for IPv6, and 6to4 (`2002::/16`), which tunnels to any IPv4 address, private ones too. */
const RESERVED_V6: ReadonlyArray<Subnet> = [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
];

const reserved = new NodeNet.BlockList();
for (const [network, prefix] of RESERVED_V4) {
  reserved.addSubnet(network, prefix, "ipv4");
  // A NAT64 gateway turns the last 32 bits of this prefix into the IPv4 address it connects to.
  reserved.addSubnet(`64:ff9b::${network}`, 96 + prefix, "ipv6");
}
for (const [network, prefix] of RESERVED_V6) reserved.addSubnet(network, prefix, "ipv6");

/** RFC 4291 §2.4: every global unicast address allocated so far lies in `2000::/3`. */
const routable = new NodeNet.BlockList();
routable.addSubnet("2000::", 3, "ipv6");
routable.addSubnet("64:ff9b::", 96, "ipv6");

/** An IPv4 address in IPv6 dress, which the kernel connects to as IPv4. */
const MAPPED = /^::ffff:([a-f0-9]+):([a-f0-9]+)$/u;

/** The canonical spelling of `address` when it is a globally routable unicast address. */
export const publicAddress = (address: string): string | undefined => {
  const family = NodeNet.isIP(address);
  if (family === 4) return reserved.check(address, "ipv4") ? undefined : address;
  if (family === 0 || address.includes("%")) return undefined;
  const canonical = new URL(`http://[${address}]`).hostname.slice(1, -1);
  const mapped = MAPPED.exec(canonical);
  if (mapped !== null) {
    const [high = 0, low = 0] = mapped.slice(1).map((group) => Number.parseInt(group, 16));
    return publicAddress(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
  }
  return routable.check(canonical, "ipv6") && !reserved.check(canonical, "ipv6")
    ? canonical
    : undefined;
};
