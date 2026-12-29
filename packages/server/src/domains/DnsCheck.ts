/**
 * Looks up DNS records past every cache: a resolver that was asked before a record existed keeps
 * saying so for minutes. The zone's own nameservers are asked first, and the node's recursive
 * resolvers when those have no answer. The zone's holder chose where its nameservers are, so only
 * public addresses are asked.
 */
import * as NodeDnsPromises from "node:dns/promises";

import type { Gateway } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import * as CloudflareIps from "./CloudflareIps.ts";
import * as DnsAddresses from "./DnsAddresses.ts";
import * as Hostnames from "./Hostnames.ts";

/** Transient DNS resolver failure (excluding NXDOMAIN/NODATA). */
class DnsLookupFailed extends Schema.TaggedError<DnsLookupFailed>()("DnsLookupFailed", {
  hostname: Schema.String,
  detail: Schema.String,
}) {}

export interface Resolver {
  readonly resolve4: (hostname: string) => Promise<ReadonlyArray<string>>;
  readonly resolve6: (hostname: string) => Promise<ReadonlyArray<string>>;
  readonly resolveTxt: (hostname: string) => Promise<ReadonlyArray<ReadonlyArray<string>>>;
  readonly resolveNs: (hostname: string) => Promise<ReadonlyArray<string>>;
  readonly resolveCname: (hostname: string) => Promise<ReadonlyArray<string>>;
}

/** Makes a resolver that asks exactly `servers`, in order. */
export type Connect = (servers: ReadonlyArray<string>) => Resolver;

export interface DnsCheckOptions {
  readonly nodeAddresses: ReadonlyArray<string>;
  readonly connect?: Connect;
}

interface Answer {
  readonly name: string;
  /** Who answered, if anybody. */
  readonly resolver: Gateway.DnsResolver | null;
  /** Why nobody did. */
  readonly error: string | null;
}

export interface AddressAnswer extends Answer {
  readonly records: ReadonlyArray<{
    readonly type: "A" | "AAAA";
    readonly value: string;
    readonly target: "node" | "cloudflare" | "elsewhere";
  }>;
}

export interface TxtAnswer extends Answer {
  readonly values: ReadonlyArray<string>;
}

/** Asked when a zone's own nameservers have no answer. */
export const DEFAULT_RECURSIVE: ReadonlyArray<string> = ["1.1.1.1", "8.8.8.8"];

const NO_RECORDS = new Set(["ENODATA", "ENOTFOUND", "NODATA", "NOTFOUND"]);
const SERVER_TIMEOUT_MS = 2000;
const ASK_TIMEOUT = Duration.seconds(5);
const MAX_NAMESERVERS = 3;

const connectNode: Connect = (servers) => {
  const resolver = new NodeDnsPromises.Resolver({ timeout: SERVER_TIMEOUT_MS, tries: 1 });
  resolver.setServers(Arr.fromIterable(servers));
  return resolver;
};

const codeOf = (cause: unknown) =>
  typeof cause === "object" && cause !== null && "code" in cause
    ? String(cause.code)
    : String(cause);

/** Asks one question. That a name or a record does not exist is an answer. */
const ask = <A>(hostname: string, query: () => Promise<ReadonlyArray<A>>) =>
  Effect.tryPromise({ try: query, catch: codeOf }).pipe(
    Effect.timeoutOrElse({ duration: ASK_TIMEOUT, orElse: () => Effect.fail("ETIMEOUT") }),
    Effect.catchIf(
      (code) => NO_RECORDS.has(code),
      () => Effect.succeed<ReadonlyArray<A>>([]),
    ),
    Effect.mapError((detail) => DnsLookupFailed.make({ hostname, detail })),
  );

/** The nameservers of the closest zone at or above `name`, as the resolver `upstream` knows them. */
const zoneOf = Effect.fn("DnsCheck.zoneOf")(function* (upstream: Resolver, name: string) {
  const failed = (detail: string) => DnsLookupFailed.make({ hostname: name, detail });
  for (const zone of Hostnames.ancestry(name)) {
    const found = yield* ask(zone, () => upstream.resolveNs(zone)).pipe(
      Effect.mapError(({ detail }) =>
        failed(`the nameservers of ${zone} could not be found: ${detail}`),
      ),
    );
    if (found.length === 0) continue;
    // Asked about an alias, a resolver answers with the nameservers of the name it points to. Those
    // are somebody else's, who must not get to prove this name.
    const alias = yield* ask(zone, () => upstream.resolveCname(zone));
    if (alias.length > 0) continue;
    const hosts = Arr.map(found, (host) => host.toLowerCase().replace(/\.$/u, ""));
    const located = yield* Effect.forEach(
      Arr.take(Arr.sort(hosts, Str.Order), MAX_NAMESERVERS),
      Effect.fnUntraced(
        function* (host) {
          const v4 = yield* ask(host, () => upstream.resolve4(host));
          const all = v4.length > 0 ? v4 : yield* ask(host, () => upstream.resolve6(host));
          return Arr.map(all, (address) => ({ host, address }));
        },
        Effect.orElseSucceed(() => []),
      ),
      { concurrency: MAX_NAMESERVERS },
    );
    const servers = Arr.flatMap(located, (each) =>
      Arr.take(
        Arr.flatMap(each, ({ host, address }) => {
          const server = DnsAddresses.publicAddress(address);
          return server === undefined ? [] : [{ host, server }];
        }),
        1,
      ),
    );
    if (servers.length > 0) return { zone, servers };
    const inside = Arr.map(Arr.flatten(located), ({ host, address }) => `${host} is at ${address}`);
    return yield* failed(
      inside.length === 0
        ? `the nameservers of ${zone} have no address`
        : `the nameservers of ${zone} have no public address: ${Arr.join(inside, ", ")}`,
    );
  }
  return yield* failed(`no zone was found for ${name}`);
});

const make = ({ nodeAddresses, connect = connectNode }: DnsCheckOptions) => {
  const here = Arr.map(
    nodeAddresses,
    (address) => `${address}/${address.includes(":") ? 128 : 32}`,
  );

  const lookup = Effect.fn("DnsCheck.lookup")(function* <A>(
    name: string,
    recursive: ReadonlyArray<string>,
    query: (resolver: Resolver) => Effect.Effect<ReadonlyArray<A>, DnsLookupFailed>,
  ) {
    let reason = `the nameservers of ${name}'s zone have no such record`;
    let empty: Gateway.DnsResolver | null = null;
    const zone = yield* Effect.result(zoneOf(connect(recursive), name));
    if (zone._tag === "Failure") reason = zone.failure.detail;
    else {
      for (const { host, server } of zone.success.servers) {
        const got = yield* Effect.result(query(connect([server])));
        if (got._tag === "Failure") {
          reason = `${host} failed: ${got.failure.detail}`;
          continue;
        }
        const resolver: Gateway.DnsResolver = {
          kind: "authoritative",
          server,
          name: host,
          zone: zone.success.zone,
          reason: null,
        };
        if (got.success.length > 0) return { resolver, records: got.success, error: null };
        empty = resolver;
        break;
      }
    }
    // The records of an alias are in another zone, which the recursive resolvers follow it to.
    let error = reason;
    for (const server of recursive) {
      const got = yield* Effect.result(query(connect([server])));
      if (got._tag === "Failure") {
        error = got.failure.detail;
        continue;
      }
      if (got.success.length === 0 && empty !== null) break;
      const resolver: Gateway.DnsResolver = {
        kind: "recursive",
        server,
        name: null,
        zone: null,
        reason,
      };
      return { resolver, records: got.success, error: null };
    }
    return { resolver: empty, records: [], error: empty === null ? error : null };
  });

  return {
    /** Every A and AAAA record of `name`, and whose address each is. */
    addresses: Effect.fn("DnsCheck.addresses")(function* (
      name: string,
      recursive: ReadonlyArray<string>,
      cloudflare: ReadonlyArray<string>,
    ) {
      const { records, ...answer } = yield* lookup(name, recursive, (resolver) =>
        Effect.zipWith(
          ask(name, () => resolver.resolve4(name)),
          ask(name, () => resolver.resolve6(name)),
          (v4, v6) => [
            ...Arr.map(v4, (value) => ({ type: "A" as const, value })),
            ...Arr.map(v6, (value) => ({ type: "AAAA" as const, value })),
          ],
          { concurrent: true },
        ),
      );
      const targetOf = (value: string) => {
        if (CloudflareIps.contains(here, value)) return "node";
        return CloudflareIps.contains(cloudflare, value) ? "cloudflare" : "elsewhere";
      };
      const found: AddressAnswer = {
        name,
        ...answer,
        records: Arr.map(records, (record) => ({ ...record, target: targetOf(record.value) })),
      };
      return found;
    }),
    txt: Effect.fn("DnsCheck.txt")(function* (name: string, recursive: ReadonlyArray<string>) {
      const { records, ...answer } = yield* lookup(name, recursive, (resolver) =>
        ask(name, () => resolver.resolveTxt(name)),
      );
      // One record holds several strings of at most 255 bytes, which belong together.
      const found: TxtAnswer = { name, ...answer, values: Arr.map(records, Arr.join("")) };
      return found;
    }),
  };
};

export class DnsCheck extends Context.Service<DnsCheck, ReturnType<typeof make>>()(
  "alloco/domains/DnsCheck",
) {}

export const layer = (options: DnsCheckOptions) => Layer.succeed(DnsCheck, make(options));
