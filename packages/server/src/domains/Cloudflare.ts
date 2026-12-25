import * as NodeNet from "node:net";

import { KiB, readText } from "@alloco/core/http/BoundedBody.ts";
import * as TxScope from "@alloco/core/locks/TxScope.ts";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import * as Layer from "effect/Layer";
import * as Str from "effect/String";

import { CloudflareFetchError } from "./DomainErrors.ts";

/** Cloudflare edge CIDRs trusted for `CF-Connecting-IP` and origin-lock checks. */
interface CloudflareRanges {
  readonly v4: ReadonlyArray<string>;
  readonly v6: ReadonlyArray<string>;
}

interface Shape {
  /** Fetches and validates Cloudflare's published IPv4 and IPv6 CIDR lists. */
  readonly fetchRanges: Effect.Effect<CloudflareRanges, CloudflareFetchError>;
}

export class Cloudflare extends Context.Service<Cloudflare, Shape>()("alloco/domains/Cloudflare") {}

type Family = "v4" | "v6";

interface Network {
  readonly family: Family;
  readonly address: string;
  readonly prefix: number;
}

const BITS: { readonly [F in Family]: number } = { v4: 32, v6: 128 };
const BLOCK_FAMILY: { readonly [F in Family]: NodeNet.IPVersion } = { v4: "ipv4", v6: "ipv6" };
const MAX_ENTRIES = 4096;
const MAX_LIST_BYTES = 64 * KiB;
const PREFIX = /^(?:0|[1-9]\d{0,2})$/u;

const familyOf = (address: string): Family | undefined => {
  const version = NodeNet.isIP(address);
  return version === 4 ? "v4" : version === 6 ? "v6" : undefined;
};

export const parseCidr = (text: string): Network | undefined => {
  const [address, prefixText, ...rest] = Str.split(text, "/");
  if (address === undefined || prefixText === undefined || rest.length > 0) return undefined;
  if (!PREFIX.test(prefixText)) return undefined;
  const family = familyOf(address);
  if (family === undefined) return undefined;
  const prefix = Number(prefixText);
  return prefix <= BITS[family] ? { family, address, prefix } : undefined;
};

export const contains = (cidrs: ReadonlyArray<string>, address: string): boolean => {
  const family = familyOf(address);
  if (family === undefined) return false;
  const list = new NodeNet.BlockList();
  for (const cidr of cidrs) {
    const network = parseCidr(cidr);
    if (network !== undefined && network.family === family) {
      list.addSubnet(network.address, network.prefix, BLOCK_FAMILY[family]);
    }
  }
  return list.check(address, BLOCK_FAMILY[family]);
};

export const parseList = (body: string, family: Family): ReadonlyArray<string> | string => {
  const lines = Arr.filter(Arr.map(Str.split(body, "\n"), Str.trim), Str.isNonEmpty);
  if (lines.length === 0) return "the list is empty";
  if (lines.length > MAX_ENTRIES) return `the list has more than ${MAX_ENTRIES} entries`;
  for (const line of lines) {
    const network = parseCidr(line);
    if (network === undefined) return `"${line}" is not a network CIDR`;
    if (network.family !== family) return `"${line}" is not an IP${family} network`;
  }
  return Arr.map(lines, Str.toLowerCase);
};

export interface CloudflareOptions {
  readonly v4Url?: string;
  readonly v6Url?: string;
  readonly timeout?: Duration.Duration;
}

const make = Effect.fn("Cloudflare.make")(function* (options: CloudflareOptions) {
  const client = yield* HttpClient.HttpClient;
  const timeout = options.timeout ?? Duration.seconds(15);

  const fetchList = Effect.fn("Cloudflare.fetchList")(function* (url: string, family: Family) {
    yield* TxScope.assertOutsideWriteTx("Cloudflare.fetchRanges");
    const failed = (detail: string) => CloudflareFetchError.make({ url, detail });
    const body = yield* Effect.gen(function* () {
      const response = yield* client.execute(HttpClientRequest.get(url));
      if (response.status !== 200) return yield* failed(`HTTP ${response.status}`);
      return yield* readText(response, MAX_LIST_BYTES);
    }).pipe(
      Effect.scoped,
      Effect.mapError((error) =>
        error._tag === "CloudflareFetchError" ? error : failed(error.message),
      ),
      Effect.timeoutOrElse({
        duration: timeout,
        orElse: () => Effect.fail(failed(`no answer in ${Duration.format(timeout)}`)),
      }),
    );
    const parsed = parseList(body, family);
    return typeof parsed === "string" ? yield* failed(parsed) : parsed;
  });

  const fetchRanges = Effect.all(
    {
      v4: fetchList(options.v4Url ?? "https://www.cloudflare.com/ips-v4", "v4"),
      v6: fetchList(options.v6Url ?? "https://www.cloudflare.com/ips-v6", "v6"),
    },
    { concurrency: 2 },
  );

  return Cloudflare.of({ fetchRanges });
});

export const layer = (options: CloudflareOptions = {}) => Layer.effect(Cloudflare, make(options));
