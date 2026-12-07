/**
 * SSRF guard for S3 endpoints. Allows public and private (RFC 1918, ULA) addresses, but blocks
 * loopback, link-local, and cloud metadata endpoints unless explicitly allowlisted in
 * `ALLOCO_S3_LOOPBACK_ORIGINS`.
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

export const make = (origins: ReadonlyArray<string>): Reach => {
  const allowed = originsOf(origins);
  const allowedHosts = hostsOf(origins);
  return {
    refusal: (url) => {
      if (allowed.has(url.origin)) return undefined;
      const host = bare(url.hostname);
      if (walledAddress(host)) return `${host} is a loopback or link-local address; ${ADVICE}`;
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

const lookup = (origins: ReadonlyArray<string>): NodeNet.LookupFunction => {
  const allowedHosts = hostsOf(origins);
  return (hostname, options, callback) => {
    NodeDns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
      if (error !== null) return callback(error, []);
      const walledOne = allowedHosts.has(hostname)
        ? undefined
        : addresses.find((found) => walledAddress(found.address));
      const [first] = addresses;
      if (walledOne !== undefined || first === undefined) {
        const refused: NodeJS.ErrnoException = new Error(
          walledOne === undefined
            ? `${hostname} resolves to no address`
            : `${hostname} resolves to ${walledOne.address}, a loopback or link-local address; ${ADVICE}`,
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

export const httpClient = (origins: ReadonlyArray<string>) =>
  Layer.fresh(NodeHttpClient.layerUndiciOptions({ connect: { lookup: lookup(origins) } }));
