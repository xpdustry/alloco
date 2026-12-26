/**
 * Reads a name's DNS records the way the world will see them next, never through the host's own
 * resolver: a stub such as `systemd-resolved` keeps answering "no such record" for minutes after
 * the record was published. Each lookup finds the name's zone, asks that zone's nameservers
 * directly, and only when none of them answers falls back to the node's recursive resolvers.
 * Every answer says which server gave it, and every question is bounded in time. A nameserver is
 * asked at a public address only (`DnsAddresses.ts`): its zone's holder chose the address.
 */
import * as NodeDnsPromises from "node:dns/promises";
import * as NodeNet from "node:net";

import * as Lease from "@alloco/core/locks/Lease.ts";
import * as LockOrder from "@alloco/core/locks/LockOrder.ts";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Str from "effect/String";

import { DnsLookupFailed } from "#catalog/CatalogErrors.ts";

import * as Cloudflare from "./Cloudflare.ts";
import * as DnsAddresses from "./DnsAddresses.ts";
import * as Hostnames from "./Hostnames.ts";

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
  /** Public IP addresses configured for this node. */
  readonly nodeAddresses: ReadonlyArray<string>;
  /** `node:dns` resolvers bound to the servers asked when omitted. */
  readonly connect?: Connect;
}

/** The server an answer came from: one of the zone's own nameservers, or a recursive resolver. */
interface AnsweredBy {
  readonly kind: "authoritative" | "recursive";
  /** The IP address asked. */
  readonly server: string;
  /** The nameserver's hostname; `null` for a recursive resolver. */
  readonly name: string | null;
  /** The zone the nameserver is authoritative for; `null` for a recursive resolver. */
  readonly zone: string | null;
  /** Why a recursive resolver was asked in the zone's nameservers' stead; `null` for a nameserver. */
  readonly reason: string | null;
}

export interface AddressRecord {
  readonly type: "A" | "AAAA";
  readonly value: string;
  readonly target: "node" | "cloudflare" | "elsewhere";
}

interface Answer {
  readonly name: string;
  /** `null` when no server answered. */
  readonly resolver: AnsweredBy | null;
  /** Why no server answered; `null` once one did, records or none. */
  readonly error: string | null;
}

export interface AddressAnswer extends Answer {
  readonly records: ReadonlyArray<AddressRecord>;
}

export interface TxtAnswer extends Answer {
  /** Each TXT record's strings joined (RFC 7208 §3.3 splits a value at 255 bytes). */
  readonly values: ReadonlyArray<string>;
}

/** One check's lookups: they share what they learn about zones and their nameservers. */
export interface Session {
  /** Every A and AAAA record of `hostname`, each marked as this node's, a Cloudflare edge's, or neither. */
  readonly addresses: (
    hostname: string,
    cloudflare: ReadonlyArray<string>,
  ) => Effect.Effect<AddressAnswer>;
  readonly txt: (name: string) => Effect.Effect<TxtAnswer>;
}

interface Shape {
  /** Opens a session falling back to the `recursive` resolvers' IP addresses. */
  readonly session: (recursive: ReadonlyArray<string>) => Effect.Effect<Session>;
}

export class DnsCheck extends Context.Service<DnsCheck, Shape>()("alloco/domains/DnsCheck") {}

/** Public recursive resolvers asked when a zone's own nameservers cannot be. */
export const DEFAULT_RECURSIVE: ReadonlyArray<string> = ["1.1.1.1", "8.8.8.8"];

const NO_RECORDS = new Set(["ENODATA", "ENOTFOUND", "NODATA", "NOTFOUND"]);
/** c-ares gives up on a server after this long, asked once. */
const SERVER_TIMEOUT_MS = 2000;
/** Bounds a question whatever the resolver underneath does. */
const ASK_TIMEOUT = Duration.seconds(5);
const MAX_NAMESERVERS = 3;
const MAX_CNAME_HOPS = 4;

const connectNode: Connect = (servers) => {
  const resolver = new NodeDnsPromises.Resolver({ timeout: SERVER_TIMEOUT_MS, tries: 1 });
  resolver.setServers(Arr.fromIterable(servers));
  return resolver;
};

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

const canonical = (name: string) => {
  const lower = Str.toLowerCase(name);
  return Str.endsWith(".")(lower) ? Str.slice(0, -1)(lower) : lower;
};

/** Asks one question; a name or record type that does not exist is an answer with no records. */
const ask = <A>(name: string, query: () => Promise<ReadonlyArray<A>>) =>
  Effect.tryPromise({
    try: query,
    catch: (cause) =>
      DnsLookupFailed.make({ hostname: name, detail: codeOf(cause) ?? String(cause) }),
  }).pipe(
    Effect.timeoutOrElse({
      duration: ASK_TIMEOUT,
      orElse: () => Effect.fail(DnsLookupFailed.make({ hostname: name, detail: "ETIMEOUT" })),
    }),
    Effect.catchIf(
      (error) => NO_RECORDS.has(error.detail),
      () => Effect.succeed<ReadonlyArray<A>>([]),
    ),
  );

interface Nameserver {
  readonly name: string;
  readonly address: string;
}

interface Zone {
  readonly zone: string;
  readonly servers: ReadonlyArray<Nameserver>;
}

/** Where a nameserver is: the address it is asked at, or the ones its name resolves to that are never asked. */
interface Located {
  readonly servers: ReadonlyArray<Nameserver>;
  readonly refused: ReadonlyArray<Nameserver>;
}

const NOWHERE: Located = { servers: [], refused: [] };

type Query<A> = (resolver: Resolver, name: string) => Promise<ReadonlyArray<A>>;

interface Looked<A> {
  readonly resolver: AnsweredBy | null;
  /** One list of records per query asked, in order. */
  readonly answers: ReadonlyArray<ReadonlyArray<A>>;
  readonly error: string | null;
}

const makeSession = Effect.fn("DnsCheck.session")(function* (
  connect: Connect,
  isNodeAddress: (address: string) => boolean,
  recursive: ReadonlyArray<string>,
) {
  const upstream = connect(recursive);
  const lock = yield* Lease.mutex(LockOrder.Locks.dnsZone);
  /** What the recursive resolvers said of each name asked: its zone, or `null` for no zone cut there. */
  const cuts = new Map<string, Zone | null>();

  const nameserverOf = Effect.fn("DnsCheck.nameserverOf")(function* (name: string) {
    const host = canonical(name);
    const v4 = yield* ask(host, () => upstream.resolve4(host));
    const found = v4.length > 0 ? v4 : yield* ask(host, () => upstream.resolve6(host));
    const [address] = Arr.flatMap(found, (candidate) => {
      const usable = DnsAddresses.publicAddress(candidate);
      return usable === undefined ? [] : [usable];
    });
    const located: Located =
      address === undefined
        ? { servers: [], refused: Arr.map(found, (refused) => ({ name: host, address: refused })) }
        : { servers: [{ name: host, address }], refused: [] };
    return located;
  });

  /** The name a nameserver's CNAME sends `name` on to, if it is an alias. */
  const aliasOf = (resolver: Resolver, name: string) =>
    ask(name, () => resolver.resolveCname(name)).pipe(
      Effect.map(([target]) => (target === undefined ? undefined : canonical(target))),
    );

  /** The zone whose nameservers answer for `name`: the closest name at or above it with NS records. */
  const zoneOf = (name: string) =>
    lock.use(
      Effect.gen(function* () {
        for (const candidate of Hostnames.ancestry(name)) {
          const known = cuts.get(candidate);
          if (known === null) continue;
          if (known !== undefined) return known;
          const found = yield* ask(candidate, () => upstream.resolveNs(candidate)).pipe(
            Effect.mapError((error) =>
              DnsLookupFailed.make({
                hostname: candidate,
                detail: `the nameservers of ${candidate} could not be found: ${error.detail}`,
              }),
            ),
          );
          // A resolver follows an alias and answers with its target's nameservers, which may hold nothing of `name`.
          const aliased =
            found.length > 0 &&
            candidate === name &&
            (yield* aliasOf(upstream, name)) !== undefined;
          if (found.length === 0 || aliased) {
            cuts.set(candidate, null);
            continue;
          }
          const names = Arr.take(Arr.sort(Arr.map(found, canonical), Str.Order), MAX_NAMESERVERS);
          const located = yield* Effect.forEach(
            names,
            (host) => Effect.orElseSucceed(nameserverOf(host), () => NOWHERE),
            { concurrency: MAX_NAMESERVERS },
          );
          const servers = Arr.flatMap(located, (found) => found.servers);
          if (servers.length === 0) {
            const refused = Arr.flatMap(located, (found) => found.refused);
            return yield* DnsLookupFailed.make({
              hostname: candidate,
              detail:
                refused.length === 0
                  ? `the nameservers of ${candidate} have no address`
                  : `the nameservers of ${candidate} have no public address: ${Arr.join(
                      Arr.map(refused, (server) => `${server.name} is at ${server.address}`),
                      ", ",
                    )}`,
            });
          }
          const zone: Zone = { zone: candidate, servers };
          cuts.set(candidate, zone);
          return zone;
        }
        return yield* DnsLookupFailed.make({
          hostname: name,
          detail: `no zone was found for ${name}`,
        });
      }),
    );

  const askAll = <A>(resolver: Resolver, name: string, queries: ReadonlyArray<Query<A>>) =>
    Effect.forEach(queries, (query) => ask(name, () => query(resolver, name)), {
      concurrency: "unbounded",
    });

  const fromRecursive = Effect.fn("DnsCheck.fromRecursive")(function* <A>(
    name: string,
    queries: ReadonlyArray<Query<A>>,
    earlier: string | null,
  ) {
    let last = earlier;
    for (const server of recursive) {
      const got = yield* Effect.result(askAll(connect([server]), name, queries));
      if (Result.isSuccess(got)) {
        const looked: Looked<A> = {
          resolver: { kind: "recursive", server, name: null, zone: null, reason: earlier },
          answers: got.success,
          error: null,
        };
        return looked;
      }
      last = got.failure.detail;
    }
    const failed: Looked<A> = {
      resolver: null,
      answers: Arr.map(queries, () => []),
      error: last ?? "no resolver is configured",
    };
    return failed;
  });

  const lookup: <A>(
    name: string,
    queries: ReadonlyArray<Query<A>>,
    hops?: number,
  ) => Effect.Effect<Looked<A>> = Effect.fn("DnsCheck.lookup")(function* <A>(
    name: string,
    queries: ReadonlyArray<Query<A>>,
    hops = 0,
  ) {
    const zone = yield* Effect.result(zoneOf(name));
    if (Result.isFailure(zone)) return yield* fromRecursive(name, queries, zone.failure.detail);
    let last: string | null = null;
    for (const server of zone.success.servers) {
      const resolver = connect([server.address]);
      const got = yield* Effect.result(askAll(resolver, name, queries));
      if (Result.isFailure(got)) {
        last = `${server.name} failed: ${got.failure.detail}`;
        continue;
      }
      const empty = Arr.every(got.success, (records) => records.length === 0);
      if (empty && hops < MAX_CNAME_HOPS) {
        const alias = yield* Effect.result(aliasOf(resolver, name));
        if (Result.isFailure(alias)) {
          last = `${server.name} failed: ${alias.failure.detail}`;
          continue;
        }
        if (alias.success !== undefined) return yield* lookup(alias.success, queries, hops + 1);
      }
      const looked: Looked<A> = {
        resolver: {
          kind: "authoritative",
          server: server.address,
          name: server.name,
          zone: zone.success.zone,
          reason: null,
        },
        answers: got.success,
        error: null,
      };
      return looked;
    }
    return yield* fromRecursive(name, queries, last);
  });

  const targetOf = (address: string, cloudflare: ReadonlyArray<string>) => {
    if (isNodeAddress(address)) return "node" as const;
    return Cloudflare.contains(cloudflare, address)
      ? ("cloudflare" as const)
      : ("elsewhere" as const);
  };

  const addresses: Session["addresses"] = (hostname, cloudflare) =>
    Effect.map(
      lookup<string>(hostname, [
        (resolver, name) => resolver.resolve4(name),
        (resolver, name) => resolver.resolve6(name),
      ]),
      ({ resolver, answers, error }) => ({
        name: hostname,
        resolver,
        error,
        records: Arr.flatMap(["A", "AAAA"] as const, (type, index) =>
          Arr.map(answers[index] ?? [], (value) => ({
            type,
            value,
            target: targetOf(value, cloudflare),
          })),
        ),
      }),
    );

  const txt: Session["txt"] = (name) =>
    Effect.map(
      lookup<ReadonlyArray<string>>(name, [(resolver, asked) => resolver.resolveTxt(asked)]),
      ({ resolver, answers, error }) => ({
        name,
        resolver,
        error,
        values: Arr.map(answers[0] ?? [], (chunks) => Arr.join(chunks, "")),
      }),
    );

  const session: Session = { addresses, txt };
  return session;
});

const make = (options: DnsCheckOptions) => {
  const connect = options.connect ?? connectNode;
  const isNodeAddress = addressMatcher(options.nodeAddresses);
  return DnsCheck.of({
    session: (recursive) => makeSession(connect, isNodeAddress, recursive),
  });
};

export const layer = (options: DnsCheckOptions) => Layer.succeed(DnsCheck, make(options));
