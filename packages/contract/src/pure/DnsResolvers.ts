/** The addresses a domain check may send its DNS questions to, checked alike by the node and the panel. */

/** At most this many, each of at most this many characters. */
export const MAX = 4;
export const MAX_LENGTH = 45;

const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?!$)|$)){4}$/u;
/** The interface a link-local address is on, as `fe80::1%eth0` ends. */
const ZONE = /%[0-9A-Za-z.:-]+$/u;
const MAPPED = /^::ffff:([\da-f]{1,4}):([\da-f]{1,4})$/u;

/** An IPv6 address with its zeros compressed. The URL parser reads one as the kernel does. */
const canonical = (address: string) => {
  const bare = address.replace(ZONE, "");
  if (!/^[\d:.a-f]+$/iu.test(bare) || !URL.canParse(`http://[${bare}]/`)) return undefined;
  return new URL(`http://[${bare}]/`).hostname.slice(1, -1);
};

/** An IPv4-mapped IPv6 address as the IPv4 address a dual-stack socket sends to. */
const unmapped = (address: string) => {
  const [, high, low] = MAPPED.exec(address) ?? [];
  if (high === undefined || low === undefined) return address;
  return [high, low]
    .map((part) => Number.parseInt(part, 16))
    .flatMap((part) => [part >> 8, part & 255])
    .join(".");
};

/** Why `address` cannot be a recursive resolver, if it cannot: any address a server may listen on can. */
export const problem = (address: string): string | undefined => {
  const compressed = IPV4.test(address) ? address : canonical(address);
  if (compressed === undefined) return "is not an IP address";
  const read = unmapped(compressed);
  if (read === "0.0.0.0" || read === "::") return "is the unspecified address";
  if (read === "255.255.255.255") return "is the broadcast address";
  const multicast = read.includes(":")
    ? /^ff[\da-f]{2}:/u.test(read)
    : /^2(?:2[4-9]|3\d)\./u.test(read);
  return multicast ? "is a multicast address" : undefined;
};
