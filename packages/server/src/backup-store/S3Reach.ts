/**
 * SSRF guard for S3 endpoints. Allows public and private (RFC 1918, ULA) addresses, but blocks
 * loopback, link-local, cloud metadata endpoints, the networks of alloco's project bridges (where
 * other organisations' servers listen), and the host's other Docker bridges (the node shares the
 * host's network namespace, so it reaches every container on them) unless explicitly allowlisted
 * in `ALLOCO_S3_LOOPBACK_ORIGINS`.
 *
 * Checks DNS results at connect time via custom `lookup` to block DNS rebinding; checks IP
 * literals on the request URL because Node skips `lookup` for literal IPs.
 */
import * as NodeDns from "node:dns";
import * as NodeNet from "node:net";

import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as Arr from "effect/Array";
import * as Layer from "effect/Layer";

const walled = new NodeNet.BlockList();
walled.addSubnet("127.0.0.0", 8, "ipv4");
walled.addSubnet("0.0.0.0", 8, "ipv4");
walled.addSubnet("169.254.0.0", 16, "ipv4");
// Cloud metadata endpoints outside link-local (Alibaba IPv4, AWS IMDS IPv6).
walled.addAddress("100.100.100.200", "ipv4");
walled.addAddress("::1", "ipv6");
walled.addAddress("::", "ipv6");
walled.addSubnet("fe80::", 10, "ipv6");
walled.addAddress("fd00:ec2::254", "ipv6");

/** Returns true for loopback, unspecified, link-local, or cloud metadata IPs (including IPv4-mapped IPv6 via `BlockList`). */
export const walledAddress = (address: string) => {
  const family = NodeNet.isIP(address);
  return family !== 0 && walled.check(address, family === 4 ? "ipv4" : "ipv6");
};

const familyOf = (address: string) => {
  const family = NodeNet.isIP(address);
  return family === 0 ? undefined : family === 4 ? "ipv4" : "ipv6";
};

/** Checks addresses against `networks` (`address/prefix` CIDRs), IPv4-mapped IPv6 included. */
const walledBy = (networks: ReadonlyArray<string>) => {
  const list = new NodeNet.BlockList();
  for (const network of networks) {
    const [address = "", prefix = ""] = network.split("/");
    const family = familyOf(address);
    if (family !== undefined) list.addSubnet(address, Number(prefix), family);
  }
  return (address: string) => {
    const family = familyOf(address);
    return family !== undefined && list.check(address, family);
  };
};

/** The Docker bridges' subnets as they are now, or `undefined` if they cannot be read. */
export type Bridges = () => ReadonlyArray<string> | undefined;

const NO_BRIDGES: Bridges = () => [];

/**
 * Returns a wall to check one destination's addresses against: why an address is walled off, or
 * `undefined` if it is not. Bridges come and go, so each check reads them afresh.
 */
const wallsOf = (projectNetworks: ReadonlyArray<string>, bridges: Bridges) => {
  const projectNetwork = walledBy(projectNetworks);
  return () => {
    const found = bridges();
    const bridge = found === undefined ? undefined : walledBy(found);
    return (address: string) =>
      walledAddress(address)
        ? "a loopback or link-local address"
        : projectNetwork(address)
          ? "on a project network of this node"
          : bridge === undefined
            ? "not known to be off a Docker bridge, as the host's routes could not be read"
            : bridge(address)
              ? "on a Docker bridge of this host"
              : undefined;
  };
};

const bare = (hostname: string) =>
  hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;

const ADVICE = "the node admin can allow its origin with ALLOCO_S3_LOOPBACK_ORIGINS";

export interface Reach {
  /** Returns a refusal reason if `url` is blocked, or `undefined` if allowed. */
  readonly refusal: (url: URL) => string | undefined;
}

export const originsOf = (origins: ReadonlyArray<string>) =>
  new Set(Arr.map(origins, (origin) => new URL(origin).origin));

const hostsOf = (origins: ReadonlyArray<string>) =>
  new Set(Arr.map([...originsOf(origins)], (origin) => bare(new URL(origin).hostname)));

/**
 * `projectNetworks` holds the CIDRs of alloco's project bridges and `bridges` reads the host's
 * Docker bridges: no backup may reach either.
 */
export const make = (
  origins: ReadonlyArray<string>,
  projectNetworks: ReadonlyArray<string> = [],
  bridges: Bridges = NO_BRIDGES,
): Reach => {
  const allowed = originsOf(origins);
  const allowedHosts = hostsOf(origins);
  const walls = wallsOf(projectNetworks, bridges);
  return {
    refusal: (url) => {
      if (allowed.has(url.origin)) return undefined;
      const host = bare(url.hostname);
      const walled = NodeNet.isIP(host) === 0 ? undefined : walls()(host);
      if (walled !== undefined) return `${host} is ${walled}; ${ADVICE}`;
      // `lookup` allowlists by hostname (any port), so enforce exact origin/port match here.
      return allowedHosts.has(host)
        ? `only ${Arr.join(
            Arr.filter([...allowed], (origin) => bare(new URL(origin).hostname) === host),
            ", ",
          )} may reach ${host}; ${ADVICE}`
        : undefined;
    },
  };
};

export const anywhere: Reach = { refusal: () => undefined };

const lookup = (
  origins: ReadonlyArray<string>,
  projectNetworks: ReadonlyArray<string>,
  bridges: Bridges,
): NodeNet.LookupFunction => {
  const allowedHosts = hostsOf(origins);
  const walls = wallsOf(projectNetworks, bridges);
  return (hostname, options, callback) => {
    NodeDns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
      if (error !== null) return callback(error, []);
      const wall = walls();
      const walledOne = allowedHosts.has(hostname)
        ? undefined
        : addresses.find((found) => wall(found.address) !== undefined);
      const [first] = addresses;
      if (walledOne !== undefined || first === undefined) {
        const refused: NodeJS.ErrnoException = new Error(
          walledOne === undefined
            ? `${hostname} resolves to no address`
            : `${hostname} resolves to ${walledOne.address}, ${wall(walledOne.address)}; ${ADVICE}`,
        );
        refused.code = walledOne === undefined ? "ENOTFOUND" : "EACCES";
        return callback(refused, []);
      }
      return options.all === true
        ? callback(null, addresses)
        : callback(null, first.address, first.family);
    });
  };
};

/**
 * How long a connection waits for its next request. Buckets close idle ones after 5 to 20 seconds;
 * a request that meets one just closed fails as dropped, and `S3Store` sends it again.
 */
const IDLE_CONNECTION_MS = 10_000;

export const httpClient = (
  origins: ReadonlyArray<string>,
  projectNetworks: ReadonlyArray<string> = [],
  bridges: Bridges = NO_BRIDGES,
) =>
  Layer.fresh(
    NodeHttpClient.layerNodeHttpOptions({
      lookup: lookup(origins, projectNetworks, bridges),
      keepAlive: true,
      timeout: IDLE_CONNECTION_MS,
    }),
  );
