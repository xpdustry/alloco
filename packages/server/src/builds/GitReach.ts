/**
 * SSRF guard for git fetches: resolves the repository host before starting the worker, blocks
 * private/loopback/link-local/multicast/node-owned IPs, and pins the verified IPs via curl's
 * `CURLOPT_RESOLVE` so DNS rebinding cannot bypass the check.
 */
import * as NodeDnsPromises from "node:dns/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";

import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";

export interface Resolved {
  readonly address: string;
  readonly family: number;
}

export type Lookup = (hostname: string) => Promise<ReadonlyArray<Resolved>>;

export const systemLookup: Lookup = (hostname) =>
  NodeDnsPromises.lookup(hostname, { all: true, order: "verbatim" });

/** Stub resolver returning TEST-NET-1 (`192.0.2.10`) for offline tests and fake nodes. */
export const fakeLookup: Lookup = () => Promise.resolve([{ address: "192.0.2.10", family: 4 }]);

const walled = new NodeNet.BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 3],
] as const) {
  walled.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const) {
  walled.addSubnet(network, prefix, "ipv6");
}

/** Returns true for invalid, unspecified, loopback, private, CGNAT, link-local, multicast, or IPv4-mapped IPv6 addresses. */
export const walledAddress = (address: string) => {
  const family = NodeNet.isIP(address);
  return family === 0 || walled.check(address, family === 4 ? "ipv4" : "ipv6");
};

export const interfaceAddresses = (): ReadonlyArray<string> =>
  Arr.flatMap(Object.values(NodeOS.networkInterfaces()), (found) =>
    Arr.map(found ?? [], (info) => info.address),
  );

const ownList = (own: ReadonlyArray<string>) => {
  const list = new NodeNet.BlockList();
  for (const address of own) {
    const family = NodeNet.isIP(address);
    if (family !== 0) list.addAddress(address, family === 4 ? "ipv4" : "ipv6");
  }
  return list;
};

export type Reach = { readonly resolve: string } | { readonly problem: string };

const codeOf = (cause: unknown) =>
  typeof cause === "object" && cause !== null && "code" in cause ? String(cause.code) : undefined;

/** Resolves `repository` into a curl `CURLOPT_RESOLVE` entry (`host:port:ip,...`), rejecting walled or node-owned IPs. */
export const reach = (
  repository: string,
  lookup: Lookup,
  own: ReadonlyArray<string> = [],
): Effect.Effect<Reach> => {
  const url = new URL(repository);
  const host = url.hostname;
  const owned = ownList(own);
  const refused = (address: string) => {
    const family = NodeNet.isIP(address);
    return walledAddress(address) || owned.check(address, family === 4 ? "ipv4" : "ipv6");
  };
  return Effect.tryPromise({
    try: () => lookup(host),
    catch: (cause) => codeOf(cause) ?? "lookup failed",
  }).pipe(
    Effect.map((found): Reach => {
      const walledOne = Arr.findFirst(found, (resolved) => refused(resolved.address));
      if (walledOne._tag === "Some") {
        return {
          problem: `${host} resolves to ${walledOne.value.address}, an address builds may not fetch from.`,
        };
      }
      if (found.length === 0) return { problem: `${host} resolves to no address.` };
      const addresses = Arr.map(found, (resolved) =>
        resolved.family === 6 ? `[${resolved.address}]` : resolved.address,
      );
      return {
        resolve: `${host}:${url.port === "" ? "443" : url.port}:${Arr.join(addresses, ",")}`,
      };
    }),
    Effect.catch((code) =>
      Effect.succeed<Reach>({ problem: `${host} could not be resolved (${code}).` }),
    ),
  );
};
