import * as NodeDnsPromises from "node:dns/promises";
import * as NodeNet from "node:net";

import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Cloudflare from "#gateway/Cloudflare.ts";

import { DnsLookupFailed } from "./Errors.ts";

interface Shape {
  /** Returns true if `hostname` resolves to at least one address and every resolved address is this node's or a Cloudflare edge IP. */
  readonly pointsAtNode: (
    hostname: string,
    cloudflare: ReadonlyArray<string>,
  ) => Effect.Effect<boolean, DnsLookupFailed>;
  /**
   * Returns true if any TXT record at `name` equals `expected` after joining split 255-byte
   * character strings (RFC 7208 §3.3).
   */
  readonly hasTxt: (name: string, expected: string) => Effect.Effect<boolean, DnsLookupFailed>;
}

export class DnsCheck extends Context.Service<DnsCheck, Shape>()("alloco/catalog/DnsCheck") {}

export interface Resolver {
  readonly resolve4: (hostname: string) => Promise<ReadonlyArray<string>>;
  readonly resolve6: (hostname: string) => Promise<ReadonlyArray<string>>;
  readonly resolveTxt: (hostname: string) => Promise<ReadonlyArray<ReadonlyArray<string>>>;
}

export interface DnsCheckOptions {
  /** Public IP addresses configured for this node. */
  readonly nodeAddresses: ReadonlyArray<string>;
  readonly resolver?: Resolver;
}

const NO_RECORDS = new Set(["ENODATA", "ENOTFOUND", "NODATA", "NOTFOUND"]);

const codeOf = (cause: unknown) =>
  typeof cause === "object" && cause !== null && "code" in cause ? String(cause.code) : undefined;

const addressMatcher = (addresses: ReadonlyArray<string>) => {
  const v4 = new NodeNet.BlockList();
  const v6 = new NodeNet.BlockList();
  for (const address of addresses) {
    const family = NodeNet.isIP(address);
    if (family === 4) v4.addAddress(address, "ipv4");
    else if (family === 6) v6.addAddress(address, "ipv6");
  }
  return (address: string) => {
    const family = NodeNet.isIP(address);
    return family === 4
      ? v4.check(address, "ipv4")
      : family === 6
        ? v6.check(address, "ipv6")
        : false;
  };
};

const make = (options: DnsCheckOptions) => {
  const resolver: Resolver = options.resolver ?? NodeDnsPromises;
  const isNodeAddress = addressMatcher(options.nodeAddresses);

  const lookup = <A>(hostname: string, query: (hostname: string) => Promise<ReadonlyArray<A>>) =>
    Effect.tryPromise({
      try: () => query(hostname),
      catch: (cause) => DnsLookupFailed.make({ hostname, detail: codeOf(cause) ?? String(cause) }),
    }).pipe(
      Effect.catchIf(
        (error) => NO_RECORDS.has(error.detail),
        () => Effect.succeed<ReadonlyArray<A>>([]),
      ),
    );

  const pointsAtNode: Shape["pointsAtNode"] = (hostname, cloudflare) =>
    Effect.map(
      Effect.all(
        [
          lookup(hostname, (name) => resolver.resolve4(name)),
          lookup(hostname, (name) => resolver.resolve6(name)),
        ],
        {
          concurrency: 2,
        },
      ),
      ([v4, v6]) => {
        const addresses = [...v4, ...v6];
        return (
          addresses.length > 0 &&
          Arr.every(
            addresses,
            (address) => isNodeAddress(address) || Cloudflare.contains(cloudflare, address),
          )
        );
      },
    );

  const hasTxt: Shape["hasTxt"] = (name, expected) =>
    Effect.map(
      lookup(name, (record) => resolver.resolveTxt(record)),
      (records) => Arr.some(records, (chunks) => Arr.join(chunks, "") === expected),
    );

  return DnsCheck.of({ pointsAtNode, hasTxt });
};

export const layer = (options: DnsCheckOptions) => Layer.succeed(DnsCheck, make(options));
