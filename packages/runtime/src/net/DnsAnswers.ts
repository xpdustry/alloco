import * as Arr from "effect/Array";
import * as NetAddress from "effect/net/NetAddress";
import * as Result from "effect/Result";

import { canonicalName, type Entry, LOCAL_SUFFIX, type View } from "./DnsRegistry.ts";
import * as DnsWire from "./DnsWire.ts";

export type Decision =
  | { readonly _tag: "Respond"; readonly response: Uint8Array }
  | { readonly _tag: "Forward" };

const TTL_SECONDS = 5;

const respond = (
  query: DnsWire.Query,
  rcode: DnsWire.Rcode,
  answers: ReadonlyArray<DnsWire.Answer> = [],
): Decision => ({
  _tag: "Respond",
  response: DnsWire.respond(query, rcode, answers, TTL_SECONDS),
});

const addressesOf = (entry: Entry, type: number, owner?: string): ReadonlyArray<DnsWire.Answer> => {
  const at = owner === undefined ? {} : { owner };
  const { A, AAAA, ANY } = DnsWire.Type;
  return [
    ...(type === A || type === ANY ? [{ type: "A", address: entry.ipv4, ...at } as const] : []),
    ...((type === AAAA || type === ANY) && entry.ipv6 !== null
      ? [{ type: "AAAA", address: entry.ipv6, ...at } as const]
      : []),
  ];
};

/** `4.3.2.10.in-addr.arpa` → `10.2.3.4`, for the private networks (RFC 6303). */
const PRIVATE_REVERSE4 =
  /^(?:(?:\d+\.)*10|(?:\d+\.)*(?:1[6-9]|2\d|3[01])\.172|(?:\d+\.)*168\.192|(?:\d+\.)*254\.169|(?:\d+\.)*127)\.in-addr\.arpa$/u;
/** `fc00::/7` and `fe80::/10`. */
const PRIVATE_REVERSE6 = /(?:^|\.)(?:[cd]\.f|[89ab]\.e\.f)\.ip6\.arpa$/u;

/** One label for each nibble (RFC 3596, section 2.5). */
const REVERSED_IPV6 = /^(?:[0-9a-f]\.){32}ip6\.arpa$/u;

const addressIn = (name: string): string | undefined => {
  if (name.endsWith(".in-addr.arpa")) {
    return Arr.join(Arr.reverse(name.slice(0, -".in-addr.arpa".length).split(".")), ".");
  }
  if (!REVERSED_IPV6.test(name)) return undefined;
  const nibbles = Arr.reverse(name.slice(0, -".ip6.arpa".length).split("."));
  const segments = Arr.map(Arr.chunksOf(nibbles, 4), (segment) => Arr.join(segment, ""));
  return Result.match(NetAddress.ipv6FromString(Arr.join(segments, ":")), {
    onFailure: () => undefined,
    onSuccess: NetAddress.formatIp,
  });
};

/** A single label asked for its own zone's records is a top-level domain, not a container. */
const ZONE_TYPES: ReadonlySet<number> = new Set([
  DnsWire.Type.NS,
  DnsWire.Type.SOA,
  DnsWire.Type.DS,
  DnsWire.Type.DNSKEY,
]);

const isLocalOnly = ({ name, type }: DnsWire.Query) =>
  name === LOCAL_SUFFIX.slice(1) ||
  name.endsWith(LOCAL_SUFFIX) ||
  (name !== "" && !name.includes(".") && !ZONE_TYPES.has(type));

/** A forwarded query carries data out, so a client without internet access is refused. */
export const decide = (view: View, client: string, query: DnsWire.Query): Decision => {
  const { noSuchName, refused, success } = DnsWire.Rcode;
  const found = view.find(query.name);
  if (found?._tag === "Container") {
    return respond(query, success, addressesOf(found.entry, query.type));
  }
  if (found?._tag === "Alias") {
    const target = canonicalName(found.entry);
    const alias = { type: "CNAME", target } as const;
    return respond(query, success, [alias, ...addressesOf(found.entry, query.type, target)]);
  }
  if (PRIVATE_REVERSE4.test(query.name) || PRIVATE_REVERSE6.test(query.name)) {
    const address = addressIn(query.name);
    const entry = address === undefined ? undefined : view.at(address);
    if (entry === undefined) return respond(query, noSuchName);
    const pointer = { type: "PTR", target: canonicalName(entry) } as const;
    return respond(query, success, query.type === DnsWire.Type.PTR ? [pointer] : []);
  }
  if (isLocalOnly(query)) return respond(query, noSuchName);
  return view.at(client)?.egress === "internet" ? { _tag: "Forward" } : respond(query, refused);
};
