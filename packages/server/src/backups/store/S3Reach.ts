/**
 * The HTTP client for buckets. An organisation names its own endpoint, so each request resolves the
 * name, refuses the node's own networks, and then connects to the address it checked.
 */
import { userAgent } from "@alloco/contract";
import * as BunHttpClient from "@effect/platform-bun/BunHttpClient";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientError, HttpClientRequest } from "effect/http";
import * as Layer from "effect/Layer";
import { IpNetwork, NetAddress } from "effect/net";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";

import { publicAddress } from "#domains/DnsAddresses.ts";

const within = (networks: ReadonlyArray<string>) => {
  const subnets = Arr.map(networks, IpNetwork.fromStringUnsafe);
  return (ip: NetAddress.IpAddress) =>
    Arr.some(subnets, IpNetwork.contains(NetAddress.toCanonical(ip)));
};

const local = within([
  "127.0.0.0/8",
  "0.0.0.0/8",
  "169.254.0.0/16",
  "100.100.100.200/32",
  "::1/128",
  "::/128",
  "fe80::/10",
  "fd00:ec2::254/128",
]);
const translated = within(["64:ff9b::/96", "2002::/16"]);

const reserved = (ip: NetAddress.IpAddress) =>
  !NetAddress.isUnicast(ip) ||
  (NetAddress.isIpv6Address(ip) && NetAddress.isIpv4Mapped(ip)) ||
  (translated(ip) && publicAddress(NetAddress.formatIp(ip)) === undefined);

export const originsOf = (origins: ReadonlyArray<string>) =>
  new Set(Arr.map(origins, (origin) => new URL(origin).origin));

export const failure = (
  request: HttpClientRequest.HttpClientRequest,
  description: string,
  cause?: unknown,
) =>
  new HttpClientError.HttpClientError({
    reason: new HttpClientError.TransportError({ request, description, cause }),
  });

/** Unlike a `failure`, never sent again. */
const refused = (request: HttpClientRequest.HttpClientRequest, description: string) =>
  new HttpClientError.HttpClientError({
    reason: new HttpClientError.InvalidUrlError({ request, description }),
  });

const resolve = (hostname: string) =>
  Bun.dns
    .lookup(hostname, { backend: "system", family: 0, socketType: "tcp" })
    .then(Arr.map(({ address }) => address));

const CONNECT_FAILURES = new Set<unknown>([
  "ECONNREFUSED",
  "ENETUNREACH",
  "ENETDOWN",
  "EHOSTUNREACH",
  "ETIMEDOUT",
]);

const neverConnected = ({ cause }: HttpClientError.HttpClientError) =>
  Predicate.hasProperty(cause, "code") && CONNECT_FAILURES.has(cause.code);

export interface Options {
  /** Every subnet a project bridge may use. */
  readonly projectNetworks?: ReadonlyArray<string>;
  readonly lookup?: (hostname: string) => Promise<ReadonlyArray<string>>;
  readonly ca?: string;
}

/** `origins` may be anywhere: the node admin allowed them. */
export const httpClient = (
  origins: ReadonlyArray<string>,
  { projectNetworks = [], lookup = resolve, ca }: Options = {},
) => {
  const allowed = originsOf(origins);
  const inProject = within(projectNetworks);
  const walled = (ip: NetAddress.IpAddress) => local(ip) || inProject(ip) || reserved(ip);

  const addressesOf = Effect.fnUntraced(function* (
    request: HttpClientRequest.HttpClientRequest,
    url: URL,
    hostname: string,
  ) {
    const literal = NetAddress.ipFromString(hostname);
    const addresses = Result.isSuccess(literal)
      ? [literal.success]
      : yield* Effect.tryPromise({
          try: () => lookup(hostname).then(Arr.map(NetAddress.ipFromStringUnsafe)),
          catch: (cause) => failure(request, `Cannot resolve ${hostname}.`, cause),
        });
    const wall = allowed.has(url.origin) ? undefined : Arr.findFirst(addresses, walled);
    if (wall?._tag === "Some") {
      return yield* refused(
        request,
        `${hostname} is at ${NetAddress.formatIp(wall.value)}, an address of this node or a reserved one. The node admin can allow its origin with ALLOCO_S3_LOOPBACK_ORIGINS.`,
      );
    }
    // A node without IPv6 gives up on an IPv6 address only once the kernel does.
    return Arr.sortWith(addresses, NetAddress.isIpv6Address, (a, b) => (a === b ? 0 : a ? 1 : -1));
  });

  return Layer.effect(
    HttpClient.HttpClient,
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const session = yield* Effect.acquireDisposable(
        Effect.sync(() => new Bun.FetchSession({ keepAlive: { idleTimeout: 10 }, proxy: false })),
      );
      const send = Effect.fnUntraced(function* (request: HttpClientRequest.HttpClientRequest) {
        const url = URL.parse(request.url);
        if (url === null || !/^https?:$/u.test(url.protocol)) {
          return yield* refused(request, "S3 requires an HTTP or HTTPS URL.");
        }
        const serverName = url.hostname.replace(/^\[(.*)\]$/u, "$1");
        const addresses = yield* addressesOf(request, url, serverName);
        const options: BunHttpClient.Options = {
          session,
          redirect: "manual",
          decompress: false,
          timeout: false,
          ...(url.protocol === "https:"
            ? { tls: { serverName, ca, rejectUnauthorized: true } }
            : {}),
        };
        // The S3 client names itself, and the signature leaves that header out.
        const signed = HttpClientRequest.setHeaders(request, {
          host: url.host,
          "user-agent": userAgent(),
        });
        const sendTo = (address: NetAddress.IpAddress) => {
          const target = new URL(url);
          target.hostname = NetAddress.formatUrlHost(address);
          return client.execute(HttpClientRequest.setUrl(signed, target.href)).pipe(
            Effect.provideService(BunHttpClient.RequestInit, options),
            Effect.mapError((error) =>
              failure(request, "Could not reach the bucket.", error.cause),
            ),
          );
        };
        const [first, ...others] = Arr.map(addresses, sendTo);
        if (first === undefined) return yield* failure(request, `${serverName} has no address.`);
        return yield* Arr.reduce(others, first, (sent, next) =>
          Effect.catchIf(sent, neverConnected, () => next),
        );
      });
      return HttpClient.makeWith(Effect.flatMap(send), client.preprocess);
    }),
  ).pipe(Layer.provide(BunHttpClient.layer));
};
