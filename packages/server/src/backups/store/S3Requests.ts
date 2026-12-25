import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import * as Bounded from "@alloco/core/fibers/Bounded.ts";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { type Headers, type HttpClientResponse, HttpClient, HttpClientRequest } from "effect/http";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Str from "effect/String";

import { type Destination, type ObjectInfo, prefixed, segmentsOf } from "./BackupDestination.ts";
import { BackupDestinationInvalid, BackupStoreError, BackupNotFound } from "./BackupStoreErrors.ts";
import * as S3Reach from "./S3Reach.ts";
import { s3ErrorOf } from "./S3Responses.ts";
import { uriEncode, sign, EMPTY_SHA256, canonicalQuery } from "./S3Signature.ts";

export type S3 = Extract<Destination, { readonly kind: "s3" }>;

export interface Limits {
  /**
   * How long one attempt at a request may take, a part's upload included. No attempt starts once a
   * request has taken one and a half times that.
   */
  readonly requestTimeout: Duration.Duration;
  /** How many times to send a request that fails in a way that may pass. */
  readonly attempts: number;
  /** The wait before a second attempt, doubled before each later one. */
  readonly retryDelay: Duration.Duration;
  readonly idleTimeout: Duration.Duration;
  readonly maxErrorBytes: number;
  readonly maxXmlBytes: number;
  /** Maximum total upload duration; multipart uploads older than this are treated as abandoned by `sweepUploads`. */
  readonly uploadTimeout: Duration.Duration;
}

const DEFAULT_LIMITS: Limits = {
  // Four 16 MiB parts sharing a 5 Mbit/s uplink.
  requestTimeout: Duration.minutes(2),
  // Gives a failing bucket about half a minute to recover.
  attempts: 6,
  retryDelay: Duration.seconds(1),
  idleTimeout: Duration.minutes(1),
  maxErrorBytes: 64 * 1024,
  maxXmlBytes: 2 * 1024 * 1024,
  // A full 160 GiB archive at 1 MB/s.
  uploadTimeout: Duration.days(2),
};

/** How long an attempt without a body to send may take, if `requestTimeout` is longer. */
const BARE_TIMEOUT = Duration.seconds(30);

export const UPLOAD_GONE = "the multipart upload was aborted before it finished";

/**
 * Connection failures that may pass. Any other is permanent: a name that does not exist, a
 * certificate that does not check out, an address `S3Reach` walls off.
 */
const DROPPED: ReadonlySet<string> = new Set([
  "EAI_AGAIN",
  "DNS_EAI_AGAIN",
  "DNS_ETIMEOUT",
  "DNS_ESERVFAIL",
  "ECONNABORTED",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETDOWN",
  "ENETUNREACH",
  "EPIPE",
  "ETIMEDOUT",
]);

const isDropped = (cause: unknown) =>
  cause instanceof Error &&
  "code" in cause &&
  typeof cause.code === "string" &&
  DROPPED.has(cause.code);

/** S3 also answers 400 `RequestTimeout` when a request's body stalls on its way. */
const isTransientStatus = (status: number, error: string | undefined) =>
  status === 408 ||
  status === 429 ||
  // 501 and 505 say the bucket cannot do this at all.
  (status >= 500 && status !== 501 && status !== 505) ||
  (status === 400 && error !== undefined && /^RequestTimeout\b/u.test(error));

interface Target {
  readonly origin: string;
  readonly host: string;
  readonly path: string;
}

const endpointOf = (destination: Pick<S3, "endpoint">) =>
  Effect.try({
    try: () => new URL(destination.endpoint),
    catch: () =>
      BackupDestinationInvalid.make({ detail: `invalid S3 endpoint: ${destination.endpoint}` }),
  }).pipe(
    Effect.filterOrFail(
      (url) => (url.protocol === "https:" || url.protocol === "http:") && url.pathname === "/",
      () =>
        BackupDestinationInvalid.make({
          detail: "an S3 endpoint is an http(s) origin with no path",
        }),
    ),
  );

const BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/u;

export const targetOf = Effect.fn("S3Store.targetOf")(function* (
  reach: S3Reach.Reach,
  destination: S3,
  key: string,
) {
  if (!BUCKET.test(destination.bucket)) {
    return yield* BackupDestinationInvalid.make({
      detail: `invalid bucket name: ${destination.bucket}`,
    });
  }
  const endpoint = yield* endpointOf(destination);
  const encodedKey = uriEncode(key, true);
  const target: Target =
    destination.addressing === "path"
      ? {
          origin: endpoint.origin,
          host: endpoint.host,
          path: `/${destination.bucket}${key === "" ? "" : `/${encodedKey}`}`,
        }
      : {
          origin: `${endpoint.protocol}//${destination.bucket}.${endpoint.host}`,
          host: `${destination.bucket}.${endpoint.host}`,
          path: `/${encodedKey}`,
        };
  const targetUrl = URL.parse(target.origin);
  if (targetUrl === null) {
    return yield* BackupDestinationInvalid.make({
      detail: "virtual-hosted S3 addressing requires a hostname endpoint",
    });
  }
  const refusal = reach.refusal(targetUrl);
  if (refusal !== undefined) return yield* BackupDestinationInvalid.make({ detail: refusal });
  return target;
});

export const fullKey = Effect.fn("S3Store.fullKey")(function* (destination: S3, key: string) {
  yield* segmentsOf(key);
  if (destination.prefix !== "") yield* segmentsOf(destination.prefix.replace(/\/$/u, ""));
  return prefixed(destination.prefix, key);
});

export interface Call {
  readonly method: "GET" | "PUT" | "POST" | "DELETE" | "HEAD";
  readonly query?: ReadonlyArray<readonly [string, string]>;
  readonly body?: Uint8Array;
  readonly bodySha256?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export type Reply<A> =
  | { readonly xml: (text: string) => Effect.Effect<A, BackupStoreError> }
  | { readonly headers: (headers: Headers.Headers) => Effect.Effect<A, BackupStoreError> };

export const readXml = { xml: Effect.succeed<string> };
export const readHeaders = { headers: Effect.succeed<Headers.Headers> };

const boundedBody = (response: HttpClientResponse.HttpClientResponse, cap: number) =>
  Effect.suspend(() => {
    if (response.request.method === "HEAD" || response.status === 204 || response.status === 304) {
      return Effect.succeed({ text: "", over: false });
    }
    const chunks: Array<Uint8Array> = [];
    let size = 0;
    return Bounded.eachWhile(response.stream, (chunk) =>
      Effect.sync(() => {
        chunks.push(chunk.length > cap - size ? chunk.subarray(0, cap - size) : chunk);
        size += chunk.length;
        return size <= cap;
      }),
    ).pipe(
      Effect.map(() => {
        const joined = new Uint8Array(Math.min(size, cap));
        let offset = 0;
        for (const chunk of chunks) {
          joined.set(chunk, offset);
          offset += chunk.length;
        }
        return {
          text: new TextDecoder().decode(joined),
          over: size > cap,
        };
      }),
    );
  });

export const infoOf = (key: string, headers: Headers.Headers): ObjectInfo => {
  const etag = headers["etag"];
  const bytes = Number(headers["content-length"] ?? "0");
  return etag === undefined ? { key, bytes } : { key, bytes, etag };
};

interface S3RequestsDependencies {
  readonly overrides: Partial<Limits>;
  readonly reach: S3Reach.Reach;
}

export const makeS3Requests = Effect.fnUntraced(function* ({
  overrides,
  reach,
}: S3RequestsDependencies) {
  const client = yield* HttpClient.HttpClient;

  const limits: Limits = { ...DEFAULT_LIMITS, ...overrides };

  const scopedClient = HttpClient.withScope(client);

  // Only signs a request, several times per 16 MiB part of an upload: no span of its own.
  const request = Effect.fnUntraced(function* (destination: S3, target: Target, call: Call) {
    const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
    const body = call.body;
    const query = call.query ?? [];
    const headers = sign({
      method: call.method,
      host: target.host,
      path: target.path,
      query,
      headers: call.headers ?? {},
      payloadSha256:
        call.bodySha256 ?? (body === undefined ? EMPTY_SHA256 : Crypto.sha256Hex(body)),
      region: destination.region,
      credentials: destination.credentials,
      now,
    });
    const search = canonicalQuery(query);
    const url = `${target.origin}${target.path}${search === "" ? "" : `?${search}`}`;
    const base = HttpClientRequest.make(call.method)(url).pipe(
      HttpClientRequest.setHeaders(headers),
    );
    return body === undefined ? base : HttpClientRequest.bodyUint8Array(base, body);
  });

  const timeoutOf = (call: Call) =>
    call.body === undefined
      ? Duration.min(limits.requestTimeout, BARE_TIMEOUT)
      : limits.requestTimeout;

  const unanswered = (operation: string, key: string, timeout: Duration.Duration) =>
    Effect.timeoutOrElse({
      duration: timeout,
      orElse: () =>
        Effect.fail(
          BackupStoreError.make({
            operation,
            key,
            detail: `the bucket did not answer within ${Duration.format(timeout)}`,
            transient: true,
          }),
        ),
    });

  /**
   * Sends a request again after each failure that may pass. A quick failure gets every attempt; a
   * silent bucket gets two, since a part keeps its slot from every other upload meanwhile.
   */
  const retried = <A, E extends { readonly _tag: string }, R>(
    request: Effect.Effect<A, E, R>,
    timeout: Duration.Duration,
  ) =>
    Effect.flatMap(Clock.currentTimeMillis, (began) =>
      Bounded.retry(request, {
        while: (error) =>
          error._tag === "BackupStoreError" && "transient" in error && error.transient === true
            ? Effect.map(
                Clock.currentTimeMillis,
                (now) => now - began < Duration.toMillis(timeout) * 1.5,
              )
            : false,
        times: limits.attempts - 1,
        schedule: Schedule.exponential(limits.retryDelay).pipe(Schedule.jittered),
      }),
    );

  const errorBody = (response: HttpClientResponse.HttpClientResponse) =>
    boundedBody(response, limits.maxErrorBytes).pipe(
      Effect.map(({ text }) => text),
      Effect.orElseSucceed(() => ""),
    );

  const failure =
    (operation: string, key: string) =>
    (error: { readonly message: string; readonly cause?: unknown }) =>
      BackupStoreError.make({
        operation,
        key,
        detail:
          error.cause instanceof Error && error.cause.message !== ""
            ? `${error.message}: ${error.cause.message}`
            : error.message,
        ...(isDropped(error.cause) ? { transient: true } : {}),
      });

  const accepted = Effect.fn("S3Store.accepted")(function* (
    operation: string,
    key: string,
    response: HttpClientResponse.HttpClientResponse,
  ) {
    if (response.status === 404) {
      // S3 returns 404 NoSuchUpload when a live multipart upload is aborted externally; report as store error, not missing bucket.
      const body = yield* errorBody(response);
      const code = s3ErrorOf(body);
      if (code !== undefined && Str.startsWith("NoSuchUpload")(code)) {
        return yield* BackupStoreError.make({
          operation,
          key,
          detail: UPLOAD_GONE,
        });
      }
      return yield* BackupNotFound.make({ key });
    }
    if (response.status < 200 || response.status >= 300) {
      const body = yield* errorBody(response);
      const detail = s3ErrorOf(body);
      return yield* BackupStoreError.make({
        operation,
        key,
        detail:
          detail === undefined ? `HTTP ${response.status}` : `HTTP ${response.status}: ${detail}`,
        ...(isTransientStatus(response.status, detail) ? { transient: true } : {}),
      });
    }
    return response;
  });

  const headersOf = (
    operation: string,
    key: string,
    response: HttpClientResponse.HttpClientResponse,
  ) =>
    boundedBody(response, limits.maxErrorBytes).pipe(
      Effect.mapBoth({
        onFailure: failure(operation, key),
        onSuccess: () => response.headers,
      }),
    );

  const xml = (operation: string, key: string, response: HttpClientResponse.HttpClientResponse) =>
    boundedBody(response, limits.maxXmlBytes).pipe(
      Effect.mapError(failure(operation, key)),
      Effect.filterOrFail(
        ({ over }) => !over,
        () =>
          BackupStoreError.make({
            operation,
            key,
            detail: `the answer is larger than ${limits.maxXmlBytes} bytes`,
          }),
      ),
      Effect.map(({ text }) => text),
    );

  const attempt = Effect.fn("S3Store.attempt")(function* <A>(
    operation: string,
    key: string,
    destination: S3,
    target: Target,
    call: Call,
    reply: Reply<A>,
  ): Effect.fn.Return<A, BackupStoreError | BackupNotFound> {
    return yield* Effect.gen(function* () {
      const built = yield* request(destination, target, call);
      const response = yield* client.execute(built).pipe(Effect.mapError(failure(operation, key)));
      const answer = yield* accepted(operation, key, response);
      return yield* "xml" in reply
        ? xml(operation, key, answer).pipe(Effect.flatMap(reply.xml))
        : headersOf(operation, key, answer).pipe(Effect.flatMap(reply.headers));
    }).pipe(unanswered(operation, key, timeoutOf(call)));
  });

  const send = <A>(
    operation: string,
    key: string,
    destination: S3,
    target: Target,
    call: Call,
    reply: Reply<A>,
  ) => retried(attempt(operation, key, destination, target, call, reply), timeoutOf(call));

  const bucketMissing = (missing: BackupNotFound) =>
    Effect.fail(
      BackupStoreError.make({
        operation: "bucket",
        key: missing.key,
        detail: "the bucket does not exist",
      }),
    );

  const stat = Effect.fn("S3Store.head")(function* (
    destination: S3,
    key: string,
  ): Effect.fn.Return<Option.Option<Headers.Headers>, BackupStoreError | BackupDestinationInvalid> {
    const object = yield* fullKey(destination, key);
    const target = yield* targetOf(reach, destination, object);
    return yield* send("head", key, destination, target, { method: "HEAD" }, readHeaders).pipe(
      Effect.asSome,
      Effect.catchTags({ BackupNotFound: () => Effect.succeedNone }),
    );
  });

  return {
    send,
    bucketMissing,
    stat,
    limits,
    request,
    scopedClient,
    failure,
    accepted,
    unanswered,
    timeoutOf,
    retried,
  };
});

export type S3Requests = Effect.Success<ReturnType<typeof makeS3Requests>>;
