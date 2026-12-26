/**
 * Every download the node makes from a place it was told about, never a URL a request names:
 * each hop, redirects included, is checked by the caller's `urlProblem`, and the answer is
 * bounded in size and time. Bodies arrive as chunks so a large one is held once, and are hashed
 * as they arrive so a large one never blocks the event loop.
 */
import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import { KiB, MiB } from "@alloco/core/http/BoundedBody.ts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

const FetchReason = Schema.Literals([
  "refused",
  "unreachable",
  "rate_limited",
  "too_large",
  "status",
  "timeout",
]);
type FetchReason = typeof FetchReason.Type;

export class FetchFailed extends Schema.TaggedError<FetchFailed>()("FetchFailed", {
  reason: FetchReason,
  detail: Schema.String,
}) {}

export interface Policy {
  readonly urlProblem: (url: URL) => string | undefined;
  readonly maxBytes: number;
  readonly timeout: Duration.Duration;
  readonly headers?: Readonly<Record<string, string>>;
}

type Fetched =
  | {
      readonly _tag: "found";
      readonly chunks: ReadonlyArray<Uint8Array>;
      readonly size: number;
      readonly sha256: string;
    }
  | { readonly _tag: "missing" };

const MAX_REDIRECTS = 5;

const sizeOf = (bytes: number) =>
  bytes >= MiB ? `${Math.round(bytes / MiB)} MiB` : `${Math.round(bytes / KiB)} KiB`;

const failed = (reason: FetchReason, detail: string) => FetchFailed.make({ reason, detail });

const readChunks = (stream: Stream.Stream<Uint8Array, unknown>, maxBytes: number, host: string) =>
  Stream.runFoldEffect(
    stream.pipe(Stream.mapError(() => failed("unreachable", `${host} dropped the connection`))),
    () => ({ size: 0, chunks: new Array<Uint8Array>(), hash: Crypto.sha256Stream() }),
    (read, chunk) => {
      read.size += chunk.length;
      read.chunks.push(chunk);
      read.hash.update(chunk);
      return read.size > maxBytes
        ? Effect.fail(failed("too_large", `the answer is over ${sizeOf(maxBytes)}`))
        : Effect.succeed(read);
    },
  );

const fetchFrom = Effect.fn("HttpsFetch.fetch")(function* (start: URL, policy: Policy) {
  const http = yield* HttpClient.HttpClient;
  let at = start;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const problem = policy.urlProblem(at);
    if (problem !== undefined) return yield* failed("refused", problem);
    const response = yield* http
      .execute(
        HttpClientRequest.get(at.href).pipe(HttpClientRequest.setHeaders(policy.headers ?? {})),
      )
      .pipe(Effect.mapError(() => failed("unreachable", `${at.host} does not answer`)));
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers["location"];
      if (location === undefined || !URL.canParse(location, at.href)) {
        return yield* failed("status", `${at.host} redirects nowhere`);
      }
      at = new URL(location, at);
      continue;
    }
    if (response.status === 404) return { _tag: "missing" } satisfies Fetched;
    if (response.status === 429 || (response.status === 403 && at.hostname === "api.github.com")) {
      return yield* failed(
        "rate_limited",
        `${at.host} limits how often this node may ask (${response.status}). Try again in an hour.`,
      );
    }
    if (response.status !== 200) {
      return yield* failed("status", `${at.host} answered ${response.status}`);
    }
    const { chunks, size, hash } = yield* readChunks(response.stream, policy.maxBytes, at.host);
    return { _tag: "found", chunks, size, sha256: hash.digestHex() } satisfies Fetched;
  }
  return yield* failed("status", `the answer redirected more than ${MAX_REDIRECTS} times`);
});

export const fetchBounded = (url: string, policy: Policy) =>
  URL.canParse(url)
    ? fetchFrom(new URL(url), policy).pipe(
        Effect.scoped,
        Effect.timeoutOrElse({
          duration: policy.timeout,
          orElse: () =>
            Effect.fail(
              failed(
                "timeout",
                `the answer did not arrive within ${Duration.format(policy.timeout)}`,
              ),
            ),
        }),
      )
    : Effect.fail(failed("refused", "it is not a URL"));

export const joined = (chunks: ReadonlyArray<Uint8Array>, size: number) => {
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
};
