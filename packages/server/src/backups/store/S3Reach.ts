import * as BunHttpClient from "@effect/platform-bun/BunHttpClient";
import * as BunSocket from "@effect/platform-bun/BunSocket";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientError, HttpClientRequest } from "effect/http";
import * as Layer from "effect/Layer";
import { IpNetwork, NetAddress } from "effect/net";
import * as Result from "effect/Result";

import { publicAddress } from "#domains/DnsAddresses.ts";

const walledBy = (networks: ReadonlyArray<string>) => {
  const subnets = Arr.map(networks, IpNetwork.fromStringUnsafe);
  return (ip: NetAddress.IpAddress) =>
    Arr.some(subnets, IpNetwork.contains(NetAddress.toCanonical(ip)));
};

const local = walledBy([
  "127.0.0.0/8",
  "0.0.0.0/8",
  "169.254.0.0/16",
  "100.100.100.200/32",
  "::1/128",
  "::/128",
  "fe80::/10",
  "fd00:ec2::254/128",
]);

const translated = walledBy(["64:ff9b::/96", "2002::/16"]);

const reserved = (ip: NetAddress.IpAddress) =>
  !NetAddress.isUnicast(ip) ||
  (NetAddress.isIpv6Address(ip) && NetAddress.isIpv4Mapped(ip)) ||
  (translated(ip) && publicAddress(NetAddress.formatIp(ip)) === undefined);

export const walledAddress = (address: string) => {
  const ip = NetAddress.ipFromString(address);
  return Result.isSuccess(ip) && (local(ip.success) || reserved(ip.success));
};

const wallsOf = (projectNetworks: ReadonlyArray<string>) => {
  const projectNetwork = walledBy(projectNetworks);
  return (ip: NetAddress.IpAddress) =>
    local(ip)
      ? "a loopback, link-local or metadata address"
      : projectNetwork(ip)
        ? "on a project network of this node"
        : reserved(ip)
          ? "a reserved or mapped address"
          : undefined;
};

const bare = (hostname: string) =>
  hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;

const ADVICE = "The node admin can allow its origin with ALLOCO_S3_LOOPBACK_ORIGINS.";

export interface Reach {
  readonly refusal: (url: URL) => string | undefined;
}

export const originsOf = (origins: ReadonlyArray<string>) =>
  new Set(Arr.map(origins, (origin) => new URL(origin).origin));

const policyOf = (origins: ReadonlyArray<string>, projectNetworks: ReadonlyArray<string>) => {
  const allowed = originsOf(origins);
  const wall = wallsOf(projectNetworks);
  return (url: URL, addresses: ReadonlyArray<NetAddress.IpAddress>) => {
    if (allowed.has(url.origin)) return undefined;
    const host = bare(url.hostname);
    for (const ip of addresses) {
      const reason = wall(ip);
      if (reason === undefined) continue;
      const address = NetAddress.formatIp(ip);
      return host === address
        ? `${host} is ${reason}. ${ADVICE}`
        : `${host} resolves to ${address}, ${reason}. ${ADVICE}`;
    }
    const matches = Arr.filter([...allowed], (origin) => new URL(origin).hostname === url.hostname);
    return matches.length > 0
      ? `Only ${Arr.join(matches, ", ")} may reach ${host}. ${ADVICE}`
      : undefined;
  };
};

export const make = (
  origins: ReadonlyArray<string>,
  projectNetworks: ReadonlyArray<string> = [],
): Reach => {
  const refusal = policyOf(origins, projectNetworks);
  return {
    refusal: (url) => {
      const ip = NetAddress.ipFromString(bare(url.hostname));
      return refusal(url, Result.isSuccess(ip) ? [ip.success] : []);
    },
  };
};

export const anywhere: Reach = { refusal: () => undefined };

export const failure = (
  request: HttpClientRequest.HttpClientRequest,
  description: string,
  cause?: unknown,
) =>
  new HttpClientError.HttpClientError({
    reason: new HttpClientError.TransportError({ request, description, cause }),
  });

const resolve = (hostname: string, request: HttpClientRequest.HttpClientRequest) =>
  Effect.tryPromise({
    try: () => Bun.dns.lookup(hostname, { backend: "system", family: 0, socketType: "tcp" }),
    catch: (cause) => failure(request, `Cannot resolve ${hostname}.`, cause),
  }).pipe(Effect.map((answers) => Arr.map(answers, ({ address }) => address)));

const validatedAddresses = Effect.fnUntraced(function* (
  request: HttpClientRequest.HttpClientRequest,
  url: URL,
  lookup: typeof resolve,
  refusal: ReturnType<typeof policyOf>,
) {
  const hostname = bare(url.hostname);
  const literal = NetAddress.ipFromString(hostname);
  const targets: NetAddress.IpAddress[] = [];
  if (Result.isSuccess(literal)) targets.push(literal.success);
  else {
    const addresses = yield* lookup(hostname, request);
    for (const address of addresses) {
      const parsed = NetAddress.ipFromString(address);
      if (Result.isFailure(parsed))
        return yield* failure(request, `Invalid address for ${hostname}.`);
      targets.push(parsed.success);
    }
  }
  if (!Arr.isArrayNonEmpty(targets))
    return yield* failure(request, `${hostname} did not resolve to an address.`);
  const reason = refusal(url, targets);
  if (reason !== undefined) return yield* failure(request, reason);
  return targets;
});

const CONNECT_FAILURES = new Set([
  "ECONNREFUSED",
  "ENETUNREACH",
  "ENETDOWN",
  "EHOSTUNREACH",
  "ETIMEDOUT",
]);

const connectionFailed = (cause: unknown) =>
  cause instanceof Error &&
  "code" in cause &&
  typeof cause.code === "string" &&
  CONNECT_FAILURES.has(cause.code);

// Bun fetch exposes an idle timeout but no TCP connect deadline. Timing the whole fetch cuts off slow uploads.
const reachable = (ip: NetAddress.IpAddress, port: number, openTimeout: number) =>
  BunSocket.makeNet({ host: NetAddress.formatIp(ip), port, openTimeout }).pipe(
    Effect.flatMap((socket) => socket.reader),
    Effect.scoped,
    Effect.isSuccess,
  );

const sendTo = Effect.fnUntraced(function* (
  client: HttpClient.HttpClient,
  request: HttpClientRequest.HttpClientRequest,
  url: URL,
  targets: Arr.NonEmptyReadonlyArray<NetAddress.IpAddress>,
) {
  const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
  const openTimeout = Math.min(2000, 10_000 / targets.length);
  const signed = HttpClientRequest.setHeader(request, "host", url.host);
  const send = (target: NetAddress.IpAddress) => {
    url.hostname = NetAddress.formatUrlHost(target);
    return client
      .execute(HttpClientRequest.setUrl(signed, url.href))
      .pipe(
        Effect.mapError((error) => failure(request, "Could not reach the bucket.", error.cause)),
      );
  };
  for (const target of Arr.initNonEmpty(targets)) {
    if (!(yield* reachable(target, port, openTimeout))) continue;
    const sent = yield* Effect.result(send(target));
    if (Result.isSuccess(sent)) return sent.success;
    if (!connectionFailed(sent.failure.cause)) return yield* sent.failure;
  }
  return yield* send(Arr.lastNonEmpty(targets));
});

export const httpClient = (
  origins: ReadonlyArray<string>,
  {
    projectNetworks = [],
    lookup = resolve,
    ca,
  }: {
    readonly projectNetworks?: ReadonlyArray<string>;
    readonly lookup?: typeof resolve;
    readonly ca?: string;
  } = {},
) => {
  const refusal = policyOf(origins, projectNetworks);
  return Layer.effect(
    HttpClient.HttpClient,
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const session = yield* Effect.acquireDisposable(
        Effect.sync(() => new Bun.FetchSession({ keepAlive: { idleTimeout: 10 }, proxy: false })),
      );
      const send = Effect.fnUntraced(function* (request: HttpClientRequest.HttpClientRequest) {
        const url = URL.parse(request.url);
        if (url === null || (url.protocol !== "http:" && url.protocol !== "https:")) {
          return yield* failure(request, "S3 requires an HTTP or HTTPS URL.");
        }
        const serverName = bare(url.hostname);
        const targets = yield* validatedAddresses(request, url, lookup, refusal);
        const options: BunHttpClient.Options = {
          session,
          redirect: "manual",
          decompress: false,
          timeout: false,
          ...(url.protocol === "https:"
            ? { tls: { serverName, ca, rejectUnauthorized: true } }
            : {}),
        };
        return yield* sendTo(client, request, url, targets).pipe(
          Effect.provideService(BunHttpClient.RequestInit, options),
        );
      });
      return HttpClient.makeWith(Effect.flatMap(send), client.preprocess);
    }),
  ).pipe(Layer.provide(BunHttpClient.layer));
};
