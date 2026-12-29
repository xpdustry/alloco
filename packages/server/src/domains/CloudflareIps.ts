import * as NodeNet from "node:net";

import { KiB, readText } from "@alloco/core/http/BoundedBody.ts";
import * as TxScope from "@alloco/core/locks/TxScope.ts";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Str from "effect/String";

import { CloudflareFetchError } from "./DomainErrors.ts";

const MAX_LIST_BYTES = 64 * KiB;

const familyOf = (version: number): NodeNet.IPVersion => (version === 4 ? "ipv4" : "ipv6");

const networkOf = (cidr: string) => {
  const [, address = "", bits = ""] = /^([^/]+)\/(0|[1-9]\d{0,2})$/u.exec(cidr) ?? [];
  const version = NodeNet.isIP(address);
  const prefix = Number(bits);
  return version === 0 || prefix > (version === 4 ? 32 : 128)
    ? undefined
    : { address, prefix, family: familyOf(version) };
};

export const contains = (cidrs: ReadonlyArray<string>, address: string): boolean => {
  const list = new NodeNet.BlockList();
  for (const network of Arr.map(cidrs, networkOf)) {
    if (network !== undefined) list.addSubnet(network.address, network.prefix, network.family);
  }
  const version = NodeNet.isIP(address);
  return version !== 0 && list.check(address, familyOf(version));
};

export interface CloudflareOptions {
  readonly v4Url?: string;
  readonly v6Url?: string;
  readonly timeout?: Duration.Duration;
}

const make = Effect.fn("CloudflareIps.make")(function* (options: CloudflareOptions) {
  const client = yield* HttpClient.HttpClient;
  const timeout = options.timeout ?? Duration.seconds(15);

  const fetchList = Effect.fn("CloudflareIps.fetchList")(function* (url: string) {
    yield* TxScope.assertOutsideWriteTx("CloudflareIps.fetchRanges");
    const failed = (detail: string) => CloudflareFetchError.make({ url, detail });
    const response = yield* client.execute(HttpClientRequest.get(url)).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((ok) => readText(ok, MAX_LIST_BYTES)),
      Effect.scoped,
      Effect.timeout(timeout),
      Effect.mapError((error) => failed(error.message)),
    );
    const networks = Str.split(Str.trim(response), /\s*\n\s*/u);
    // One bad line and the origin lock would let strangers in, or everybody out.
    const wrong = Arr.findFirst(networks, (network) => networkOf(network) === undefined);
    if (Option.isSome(wrong)) return yield* failed(`"${wrong.value}" is not a network`);
    return Arr.map(networks, Str.toLowerCase);
  });

  return {
    /** Cloudflare's published IPv4 and IPv6 networks. */
    fetchRanges: Effect.map(
      Effect.forEach(
        [
          options.v4Url ?? "https://www.cloudflare.com/ips-v4",
          options.v6Url ?? "https://www.cloudflare.com/ips-v6",
        ],
        fetchList,
        { concurrency: 2 },
      ),
      Arr.flatten,
    ),
  };
});

export class CloudflareIps extends Context.Service<CloudflareIps>()(
  "alloco/domains/CloudflareIps",
  {
    make,
  },
) {}

export const layer = (options: CloudflareOptions = {}) =>
  Layer.effect(CloudflareIps, make(options));
