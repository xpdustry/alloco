/**
 * S3-compatible backup store signed directly with AWS SigV4 (no SDK). Downloads stream as they
 * arrive.
 *
 * An upload streams as `PART_BYTES` multipart parts, several at once: a bucket takes most of a
 * second to accept a part whatever its size, so parts sent one by one leave the link idle.
 * `PARTS_IN_FLIGHT` caps the parts of every upload on the node together. A part takes its slot
 * before its first byte is buffered, so uploads never buffer more than
 * `PARTS_IN_FLIGHT * PART_BYTES` (64 MiB) however many run. TLS may hold each part again, encrypted.
 *
 * Every request is sent again by itself after a failure that may pass. An upload that fails or is
 * interrupted aborts what it staged before it ends, and never deletes an object: the one under its
 * key may be another upload's. Each upload names itself in its object's metadata, so one whose last
 * answer was lost can tell whether the object is its own.
 */
import { Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import { type Headers, HttpClient, HttpClientRequest, type HttpClientResponse } from "effect/http";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";

import * as Crypto from "#crypto/Crypto.ts";
import * as Bounded from "#fibers/Bounded.ts";

import {
  type Body,
  type Destination,
  digester,
  type ObjectInfo,
  prefixed,
  type S3Credentials,
  segmentsOf,
  streamOf,
  type Written,
} from "./Destination.ts";
import {
  BackupCorrupt,
  BackupDestinationInvalid,
  BackupNotFound,
  BackupStoreError,
} from "./Errors.ts";
import * as S3Reach from "./S3Reach.ts";

type S3 = Extract<Destination, { readonly kind: "s3" }>;

/** S3 requires non-final parts >= 5 MiB and <= 10,000 parts; 16 MiB supports up to 160 GiB. */
export const PART_BYTES = 16 * 1024 * 1024;

/** Parts on their way to buckets at once, over all uploads: enough to fill a 1 Gbit/s link. */
export const PARTS_IN_FLIGHT = 4;

const EMPTY_SHA256 = Crypto.sha256Hex(new Uint8Array(0));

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

// Grace margin for bucket clock skew when judging abandoned multipart uploads.
const CLOCK_SKEW = Duration.hours(1);

/** How long a failed upload may spend aborting what it staged; `sweepUploads` gets the rest. */
const CLEAR_TIMEOUT = Duration.seconds(30);

/** Names the upload that wrote an object, in the object's metadata. */
const UPLOAD_HEADER = "x-amz-meta-alloco-upload";

const UPLOAD_GONE = "the multipart upload was aborted before it finished";

/**
 * Connection failures that may pass. Any other is permanent: a name that does not exist, a
 * certificate that does not check out, an address `S3Reach` walls off.
 */
const DROPPED: ReadonlySet<string> = new Set([
  "EAI_AGAIN",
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

const COMPLETED =
  /<\/(?:\w+:)?CompleteMultipartUploadResult>|<(?:\w+:)?CompleteMultipartUploadResult(?:\s[^>]*)?\/>/u;

/** Errors S3 may answer a completion with after it already sent a 200. */
const TRANSIENT_COMPLETION = /^(?:InternalError|RequestTimeout|ServiceUnavailable|SlowDown)\b/u;

// SigV4 requires percent-encoding all non-RFC-3986-unreserved characters, including ! ' ( ) *.
const uriEncode = (value: string, keepSlash = false) =>
  Arr.join(
    Arr.map(Str.split(value, keepSlash ? "/" : "\u0000"), (part) =>
      encodeURIComponent(part).replace(
        /[!'()*]/gu,
        (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
      ),
    ),
    "/",
  );

const amzDate = (epochMillis: number) =>
  DateTime.formatIso(DateTime.makeUnsafe(epochMillis))
    .replace(/\.\d+Z$/u, "Z")
    .replaceAll(/[-:]/gu, "");

export interface SignInput {
  readonly method: string;
  readonly host: string;
  /** Already URI-encoded path. */
  readonly path: string;
  readonly query: ReadonlyArray<readonly [string, string]>;
  /** Lowercase header names; `host`, `x-amz-date`, and `x-amz-content-sha256` are added automatically. */
  readonly headers: Readonly<Record<string, string>>;
  readonly payloadSha256: string;
  readonly region: string;
  readonly credentials: S3Credentials;
  readonly now: number;
}

const byName = (a: readonly [string, string], b: readonly [string, string]) =>
  a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0;

export const canonicalQuery = (query: ReadonlyArray<readonly [string, string]>) =>
  Arr.join(
    Arr.map(
      Arr.sort(
        Arr.map(query, ([key, value]) => [uriEncode(key), uriEncode(value)] as const),
        byName,
      ),
      ([key, value]) => `${key}=${value}`,
    ),
    "&",
  );

export const sign = (input: SignInput): Readonly<Record<string, string>> => {
  const date = amzDate(input.now);
  const day = Str.slice(0, 8)(date);
  const headers: Record<string, string> = {
    ...input.headers,
    host: input.host,
    "x-amz-content-sha256": input.payloadSha256,
    "x-amz-date": date,
  };
  const names = Arr.sort(Object.keys(headers), (a: string, b: string) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const canonicalHeaders = Arr.join(
    Arr.map(names, (name) => `${name}:${Str.trim(headers[name] ?? "")}\n`),
    "",
  );
  const signedHeaders = Arr.join(names, ";");
  const canonicalRequest = Arr.join(
    [
      input.method,
      input.path,
      canonicalQuery(input.query),
      canonicalHeaders,
      signedHeaders,
      input.payloadSha256,
    ],
    "\n",
  );
  const scope = `${day}/${input.region}/s3/aws4_request`;
  const stringToSign = Arr.join(
    ["AWS4-HMAC-SHA256", date, scope, Crypto.sha256Hex(canonicalRequest)],
    "\n",
  );
  const secret = Redacted.value(input.credentials.secretAccessKey);
  const key = Crypto.hmacSha256(
    Crypto.hmacSha256(
      Crypto.hmacSha256(Crypto.hmacSha256(`AWS4${secret}`, day), input.region),
      "s3",
    ),
    "aws4_request",
  );
  const signature = Crypto.hmacSha256Hex(key, stringToSign);
  return {
    ...headers,
    authorization: `AWS4-HMAC-SHA256 Credential=${input.credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
};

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

const targetOf = Effect.fn("S3Store.targetOf")(function* (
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

const fullKey = Effect.fn("S3Store.fullKey")(function* (destination: S3, key: string) {
  yield* segmentsOf(key);
  if (destination.prefix !== "") yield* segmentsOf(destination.prefix.replace(/\/$/u, ""));
  return prefixed(destination.prefix, key);
});

interface Call {
  readonly method: "GET" | "PUT" | "POST" | "DELETE" | "HEAD";
  readonly query?: ReadonlyArray<readonly [string, string]>;
  readonly body?: Uint8Array;
  /** The SHA-256 of `body`, if the caller already has it. */
  readonly bodySha256?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

const boundedBody = (response: HttpClientResponse.HttpClientResponse, cap: number) =>
  Effect.suspend(() => {
    const chunks: Array<Uint8Array> = [];
    let size = 0;
    return Bounded.eachWhile(response.stream, (chunk) =>
      Effect.sync(() => {
        chunks.push(chunk);
        size += chunk.length;
        return size <= cap;
      }),
    ).pipe(
      Effect.map(() => {
        const joined = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
          joined.set(chunk, offset);
          offset += chunk.length;
        }
        return {
          text: new TextDecoder().decode(joined.subarray(0, Math.min(size, cap))),
          over: size > cap,
        };
      }),
    );
  });

/** Extracts `Code: Message` from an S3 `<Error>` XML body, ignoring non-S3 response bodies. */
export const s3ErrorOf = (body: string) => {
  if (!Str.includes("<Error>")(body)) return undefined;
  const field = (name: string) => {
    const found = new RegExp(`<${name}>([^<]*)</${name}>`, "u").exec(body)?.[1];
    const text = found === undefined ? "" : Str.trim(decodeXml(found)).slice(0, 256);
    return text === "" ? [] : [text];
  };
  const parts = [...field("Code"), ...field("Message")];
  return parts.length === 0 ? "an S3 error with no code" : Arr.join(parts, ": ");
};

export const make = Effect.fn("S3Store.make")(function* (
  overrides: Partial<Limits> = {},
  reach: S3Reach.Reach = S3Reach.make([]),
) {
  const limits: Limits = { ...DEFAULT_LIMITS, ...overrides };
  const client = yield* HttpClient.HttpClient;
  const scopedClient = HttpClient.withScope(client);
  const slots = yield* Semaphore.make(PARTS_IN_FLIGHT);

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

  /** Sends a request once. `read` must read the whole answer, so its connection can be reused. */
  const attempt = Effect.fn("S3Store.attempt")(function* <A>(
    operation: string,
    key: string,
    destination: S3,
    target: Target,
    call: Call,
    read: (response: HttpClientResponse.HttpClientResponse) => Effect.Effect<A, BackupStoreError>,
  ): Effect.fn.Return<A, BackupStoreError | BackupNotFound> {
    return yield* Effect.gen(function* () {
      const built = yield* request(destination, target, call);
      const response = yield* client.execute(built).pipe(Effect.mapError(failure(operation, key)));
      const answer = yield* accepted(operation, key, response);
      return yield* read(answer);
    }).pipe(unanswered(operation, key, timeoutOf(call)));
  });

  /** Sends a request, again after each failure that may pass. Each attempt is signed afresh. */
  const send = <A>(
    operation: string,
    key: string,
    destination: S3,
    target: Target,
    call: Call,
    read: (response: HttpClientResponse.HttpClientResponse) => Effect.Effect<A, BackupStoreError>,
  ) => retried(attempt(operation, key, destination, target, call, read), timeoutOf(call));

  const bucketMissing = (missing: BackupNotFound) =>
    Effect.fail(
      BackupStoreError.make({
        operation: "bucket",
        key: missing.key,
        detail: "the bucket does not exist",
      }),
    );

  /** Reads an answer for its headers alone. */
  const headersOf =
    (operation: string, key: string) => (response: HttpClientResponse.HttpClientResponse) =>
      boundedBody(response, limits.maxErrorBytes).pipe(
        Effect.mapBoth({
          onFailure: failure(operation, key),
          onSuccess: () => response.headers,
        }),
      );

  const xml =
    (operation: string, key: string) => (response: HttpClientResponse.HttpClientResponse) =>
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

  /** Every unfinished multipart upload whose object starts with `prefix`. */
  const listUploads = Effect.fn("S3Store.listUploads")(function* (destination: S3, prefix: string) {
    const bucket = yield* targetOf(reach, destination, "");
    const pending: Array<Pending> = [];
    let marker: { readonly key: string; readonly upload: string } | undefined;
    do {
      const query: Array<readonly [string, string]> = [
        ["uploads", ""],
        ["prefix", prefix],
      ];
      if (marker !== undefined) {
        query.push(["key-marker", marker.key], ["upload-id-marker", marker.upload]);
      }
      const body = yield* send(
        "list uploads",
        prefix,
        destination,
        bucket,
        { method: "GET", query },
        xml("list uploads", prefix),
      ).pipe(Effect.catchTags({ BackupNotFound: bucketMissing }));
      const page = parseUploads(body);
      pending.push(...page.uploads);
      marker = page.next;
    } while (marker !== undefined);
    const listed: ReadonlyArray<Pending> = pending;
    return listed;
  });

  const abortUpload = Effect.fn("S3Store.abortUpload")(function* (
    destination: S3,
    key: string,
    object: string,
    id: string,
  ) {
    const target = yield* targetOf(reach, destination, object);
    yield* send(
      "abort upload",
      key,
      destination,
      target,
      { method: "DELETE", query: [["uploadId", id]] },
      headersOf("abort upload", key),
    ).pipe(
      Effect.catchTags({
        BackupNotFound: () => Effect.void,
        BackupStoreError: (error) =>
          error.detail === UPLOAD_GONE ? Effect.void : Effect.fail(error),
      }),
    );
  });

  /** The headers of the object under `key`, if there is one. */
  const stat = Effect.fn("S3Store.head")(function* (
    destination: S3,
    key: string,
  ): Effect.fn.Return<Option.Option<Headers.Headers>, BackupStoreError | BackupDestinationInvalid> {
    const object = yield* fullKey(destination, key);
    const target = yield* targetOf(reach, destination, object);
    return yield* send(
      "head",
      key,
      destination,
      target,
      { method: "HEAD" },
      headersOf("head", key),
    ).pipe(Effect.asSome, Effect.catchTags({ BackupNotFound: () => Effect.succeedNone }));
  });

  const put = Effect.fn("S3Store.put")(function* <E>(
    destination: S3,
    key: string,
    body: Body<E>,
    expectedSha256?: string,
    began: (uploadId: string) => void = () => undefined,
  ): Effect.fn.Return<Written, E | BackupStoreError | BackupCorrupt | BackupDestinationInvalid> {
    const object = yield* fullKey(destination, key);
    const target = yield* targetOf(reach, destination, object);
    const execute = <A>(
      operation: string,
      request: Call,
      read: (response: HttpClientResponse.HttpClientResponse) => Effect.Effect<A, BackupStoreError>,
    ) =>
      send(operation, key, destination, target, request, read).pipe(
        Effect.catchTags({ BackupNotFound: bucketMissing }),
      );
    const digest = digester();
    let filling: Slotted | undefined;
    const identity = { [UPLOAD_HEADER]: yield* Ids.nonce };
    let begun = 0;
    let uploadId: string | undefined;

    /**
     * Settles a failed last request: its answer may be lost after the bucket stored the object. An
     * object that does not name this upload is another's, whatever its size.
     */
    const settled = (bytes: number) =>
      Effect.catch((error: BackupStoreError) =>
        stat(destination, key).pipe(
          Effect.orElseSucceed(() => Option.none<Headers.Headers>()),
          Effect.flatMap((found) =>
            Option.isSome(found) &&
            found.value[UPLOAD_HEADER] === identity[UPLOAD_HEADER] &&
            infoOf(key, found.value).bytes === bytes
              ? Effect.succeed(found.value["etag"])
              : Effect.fail(error),
          ),
        ),
      );

    const begin = Effect.fn("S3Store.beginUpload")(function* () {
      const answer = yield* execute(
        "create upload",
        { method: "POST", query: [["uploads", ""]], headers: identity },
        xml("create upload", key),
      );
      const id = /<UploadId>([^<]+)<\/UploadId>/u.exec(answer)?.[1];
      if (id === undefined) {
        return yield* BackupStoreError.make({
          operation: "create upload",
          key,
          detail: "no UploadId in the response",
        });
      }
      began(id);
      uploadId = id;
      return id;
    });

    const uploadPart = Effect.fn("S3Store.uploadPart")(function* (id: string, part: Part) {
      const headers = yield* execute(
        "upload part",
        {
          method: "PUT",
          query: [
            ["partNumber", String(part.number)],
            ["uploadId", id],
          ],
          body: part.body,
          bodySha256: part.sha256,
        },
        headersOf("upload part", key),
      );
      const etag = headers["etag"];
      if (etag === undefined) {
        return yield* BackupStoreError.make({
          operation: "upload part",
          key,
          detail: `part ${part.number} has no ETag`,
        });
      }
      return etag;
    });

    /** Completes the upload. Buckets may say it is gone when asked again after a lost answer. */
    const complete = Effect.fn("S3Store.completeUpload")(function* (
      id: string,
      etags: ReadonlyArray<string>,
      bytes: number,
    ) {
      const parts = Arr.join(
        Arr.map(
          etags,
          (etag, index) => `<Part><PartNumber>${index + 1}</PartNumber><ETag>${etag}</ETag></Part>`,
        ),
        "",
      );
      const call: Call = {
        method: "POST",
        query: [["uploadId", id]],
        body: new TextEncoder().encode(
          `<CompleteMultipartUpload>${parts}</CompleteMultipartUpload>`,
        ),
      };
      return yield* execute("complete upload", call, (response) =>
        xml(
          "complete upload",
          key,
        )(response).pipe(
          Effect.flatMap((answer) => {
            // S3 can return HTTP 200 with an `<Error>` XML body on CompleteMultipartUpload failure.
            const refused = s3ErrorOf(answer);
            if (refused !== undefined) {
              return Effect.fail(
                BackupStoreError.make({
                  operation: "complete upload",
                  key,
                  detail: refused,
                  ...(TRANSIENT_COMPLETION.test(refused) ? { transient: true } : {}),
                }),
              );
            }
            // S3 sends spaces while it assembles the object; an answer cut short has only those.
            return COMPLETED.test(answer)
              ? Effect.succeed(xmlField(answer, "ETag"))
              : Effect.fail(
                  BackupStoreError.make({
                    operation: "complete upload",
                    key,
                    detail: "the answer does not say the upload is complete",
                    transient: true,
                  }),
                );
          }),
        ),
      ).pipe(settled(bytes));
    });

    /** An upload whose `create` answer was lost has no known ID: `sweepUploads` gets it. */
    const clear = Effect.suspend(() =>
      uploadId === undefined
        ? Effect.void
        : abortUpload(destination, key, object, uploadId).pipe(
            Effect.timeoutOption(CLEAR_TIMEOUT),
            Effect.ignore,
          ),
    );

    const upload = Effect.gen(function* () {
      // Opened before `uploads`, so closed after it: no slot is free while its part still runs.
      const slotted = yield* Effect.flatMap(Effect.scope, (scope) => Scope.fork(scope));
      const uploads = yield* FiberSet.make<string, BackupStoreError>();
      const parts: Array<Fiber.Fiber<string, BackupStoreError>> = [];
      const dispatch = Effect.fnUntraced(function* ({ part: full, slot }: Slotted) {
        filling = undefined;
        const id = uploadId ?? (yield* begin());
        const sending = Effect.ensuring(
          uploadPart(id, full.finish()),
          Scope.close(slot, Exit.void),
        );
        // oxlint-disable-next-line alloco/no-raw-fork -- each part is joined before the upload returns, in the scope and span that start it.
        const part = yield* FiberSet.run(uploads, sending);
        parts.push(part);
      });
      const fill = Effect.fnUntraced(function* (chunk: Uint8Array) {
        digest.update(chunk);
        let rest = chunk;
        while (rest.length > 0) {
          if (filling === undefined) {
            const slot = yield* Scope.fork(slotted);
            yield* Scope.provide(slots.takeScoped(1), slot);
            begun += 1;
            filling = { part: fillingPart(begun), slot };
          }
          rest = filling.part.add(rest);
          if (filling.part.isFull()) yield* dispatch(filling);
        }
      });
      const sendAll = Effect.gen(function* () {
        yield* Bounded.each(streamOf(body), fill);
        const written = digest.finish();
        // Checked while the bucket still has no object to show for it.
        if (expectedSha256 !== undefined && written.sha256 !== expectedSha256) {
          return yield* BackupCorrupt.make({
            key,
            expected: expectedSha256,
            actual: written.sha256,
          });
        }
        if (uploadId === undefined) {
          const only = filling?.part.finish();
          const etag = yield* execute(
            "put",
            {
              method: "PUT",
              headers: identity,
              body: only?.body ?? new Uint8Array(0),
              bodySha256: only?.sha256 ?? EMPTY_SHA256,
            },
            headersOf("put", key),
          ).pipe(
            Effect.map((headers) => headers["etag"]),
            settled(written.bytes),
          );
          return tagged(written, etag);
        }
        if (filling !== undefined) yield* dispatch(filling);
        const etags = yield* Fiber.joinAll(parts);
        const etag = yield* complete(uploadId, etags, written.bytes);
        return tagged(written, etag);
      });
      // The first part to fail for good ends the upload, whatever it waits on.
      return yield* Effect.raceFirst(sendAll, Effect.andThen(FiberSet.join(uploads), Effect.never));
    }).pipe(Effect.scoped);

    return yield* upload.pipe(
      Effect.timeoutOrElse({
        duration: limits.uploadTimeout,
        orElse: () =>
          Effect.fail(
            BackupStoreError.make({
              operation: "put",
              key,
              detail: `the bucket upload ran past ${Duration.format(limits.uploadTimeout)}`,
            }),
          ),
      }),
      Effect.onError(() => clear),
    );
  });

  const get = (destination: S3, key: string) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const object = yield* fullKey(destination, key);
        const target = yield* targetOf(reach, destination, object);
        const call: Call = { method: "GET" };
        const response = yield* request(destination, target, call).pipe(
          Effect.flatMap((built) => scopedClient.execute(built)),
          Effect.catchTags({ HttpClientError: (error) => Effect.fail(failure("get", key)(error)) }),
          Effect.flatMap((raw) => accepted("get", key, raw)),
          unanswered("get", key, timeoutOf(call)),
          (opening) => retried(opening, timeoutOf(call)),
        );
        return response.stream.pipe(
          Stream.mapError(failure("get", key)),
          Stream.timeoutOrElse({
            duration: limits.idleTimeout,
            orElse: () =>
              Stream.fail(
                BackupStoreError.make({
                  operation: "get",
                  key,
                  detail: `the download stalled for ${Duration.format(limits.idleTimeout)}`,
                }),
              ),
          }),
        );
      }),
    );

  const head = (destination: S3, key: string) =>
    Effect.map(
      stat(destination, key),
      Option.map((headers) => infoOf(key, headers)),
    );

  const remove = Effect.fn("S3Store.remove")(function* (destination: S3, key: string) {
    const object = yield* fullKey(destination, key);
    const target = yield* targetOf(reach, destination, object);
    // `sweepUploads` goes by the node's records, and the caller forgets this key's once it is
    // removed. So a failure that may pass fails the removal, to be tried again. A bucket that
    // refuses to list or abort uploads still gets its object removed.
    yield* listUploads(destination, object).pipe(
      Effect.flatMap((pending) =>
        Effect.forEach(
          Arr.filter(pending, (upload) => upload.key === object),
          (upload) => abortUpload(destination, key, object, upload.id),
          { concurrency: 1, discard: true },
        ),
      ),
      Effect.catchTags({
        BackupStoreError: (error) =>
          error.transient === true
            ? Effect.fail(error)
            : Effect.logWarning("the bucket kept a backup's unfinished uploads", error),
      }),
    );
    yield* send(
      "delete",
      key,
      destination,
      target,
      { method: "DELETE" },
      headersOf("delete", key),
    ).pipe(Effect.catchTags({ BackupNotFound: () => Effect.void }));
  });

  const list = Effect.fn("S3Store.list")(function* (destination: S3, prefix = "") {
    const target = yield* targetOf(reach, destination, "");
    const base = prefixed(destination.prefix, prefix);
    const found: Array<ObjectInfo> = [];
    let token: string | undefined;
    do {
      const query: Array<readonly [string, string]> = [
        ["list-type", "2"],
        ["prefix", base],
      ];
      if (token !== undefined) query.push(["continuation-token", token]);
      const body = yield* send(
        "list",
        base,
        destination,
        target,
        { method: "GET", query },
        xml("list", base),
      ).pipe(Effect.catchTags({ BackupNotFound: bucketMissing }));
      const page = parseListing(body, prefixed(destination.prefix, "").length);
      found.push(...page.objects);
      token = page.next;
    } while (token !== undefined);
    const listed: ReadonlyArray<ObjectInfo> = found;
    return listed;
  });

  /**
   * Lists and aborts abandoned multipart uploads under the destination prefix: either started and
   * finished by this process (`dead`), or owned by this node (`owns`), idle (`!busy`), and older
   * than `uploadTimeout + CLOCK_SKEW`.
   */
  const sweepUploads = Effect.fn("S3Store.sweepUploads")(function* (
    destination: S3,
    claims: {
      readonly dead: (uploadId: string) => boolean;
      readonly busy: (key: string) => boolean;
      readonly owns: (key: string) => boolean;
    },
  ) {
    const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
    const staleBefore =
      now - Duration.toMillis(limits.uploadTimeout) - Duration.toMillis(CLOCK_SKEW);
    const base = prefixed(destination.prefix, "");
    const pending = yield* listUploads(destination, base);
    const swept: Array<string> = [];
    for (const upload of pending) {
      if (!Str.startsWith(base)(upload.key)) continue;
      const key = Str.slice(base.length)(upload.key);
      const abandoned =
        claims.dead(upload.id) ||
        (claims.owns(key) &&
          !claims.busy(key) &&
          upload.initiated !== undefined &&
          upload.initiated < staleBefore);
      if (!abandoned) continue;
      yield* abortUpload(destination, key, upload.key, upload.id);
      swept.push(key);
    }
    return { swept, listed: Arr.map(pending, (upload) => upload.id) };
  });

  return { put, get, head, remove, list, sweepUploads };
});

interface Pending {
  readonly key: string;
  readonly id: string;
  readonly initiated: number | undefined;
}

const parseUploads = (body: string) => {
  const uploads = Arr.map([...body.matchAll(/<Upload>([\s\S]*?)<\/Upload>/gu)], (match) => {
    const entry = match[1] ?? "";
    const said = /<Initiated>([^<]*)<\/Initiated>/u.exec(entry)?.[1];
    const initiated = Option.getOrUndefined(
      Option.map(
        Option.flatMap(Option.fromNullishOr(said), (text) => DateTime.make(text)),
        DateTime.toEpochMillis,
      ),
    );
    const pending: Pending = {
      key: decodeXml(/<Key>([^<]*)<\/Key>/u.exec(entry)?.[1] ?? ""),
      id: decodeXml(/<UploadId>([^<]*)<\/UploadId>/u.exec(entry)?.[1] ?? ""),
      initiated,
    };
    return pending;
  });
  const truncated = /<IsTruncated>true<\/IsTruncated>/u.test(body);
  const key = /<NextKeyMarker>([^<]*)<\/NextKeyMarker>/u.exec(body)?.[1];
  const upload = /<NextUploadIdMarker>([^<]*)<\/NextUploadIdMarker>/u.exec(body)?.[1];
  return {
    uploads: Arr.filter(uploads, (pending) => pending.key !== "" && pending.id !== ""),
    next:
      truncated && key !== undefined && upload !== undefined
        ? { key: decodeXml(key), upload: decodeXml(upload) }
        : undefined,
  };
};

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  amp: "&",
};

/** XML's named and numeric character references, in one pass so `&amp;#34;` stays `&#34;`. */
const decodeXml = (value: string) =>
  value.replaceAll(
    /&(?:#x([0-9a-f]+)|#([0-9]+)|(lt|gt|quot|apos|amp));/giu,
    (whole, hex: string | undefined, decimal: string | undefined, name: string | undefined) => {
      if (name !== undefined) return NAMED_ENTITIES[name] ?? whole;
      const code = hex === undefined ? Number(decimal) : Number.parseInt(hex, 16);
      return code <= 0x10_ffff ? String.fromCodePoint(code) : whole;
    },
  );

const xmlField = (body: string, name: string) => {
  const found = new RegExp(`<${name}>([^<]*)</${name}>`, "u").exec(body)?.[1];
  return found === undefined ? undefined : decodeXml(found);
};

const parseListing = (body: string, prefixLength: number) => {
  const objects = Arr.map([...body.matchAll(/<Contents>([\s\S]*?)<\/Contents>/gu)], (match) => {
    const entry = match[1] ?? "";
    const key = decodeXml(/<Key>([^<]*)<\/Key>/u.exec(entry)?.[1] ?? "");
    const info: ObjectInfo = {
      key: Str.slice(prefixLength)(key),
      bytes: Number(/<Size>(\d+)<\/Size>/u.exec(entry)?.[1] ?? "0"),
    };
    return info;
  });
  const truncated = /<IsTruncated>true<\/IsTruncated>/u.test(body);
  const next = /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/u.exec(body)?.[1];
  return { objects, next: truncated && next !== undefined ? decodeXml(next) : undefined };
};

interface Part {
  readonly number: number;
  readonly body: Uint8Array;
  readonly sha256: string;
}

/** A part being gathered, and the scope that holds its slot until it is uploaded. */
interface Slotted {
  readonly part: ReturnType<typeof fillingPart>;
  readonly slot: Scope.Closeable;
}

const infoOf = (key: string, headers: Headers.Headers): ObjectInfo => {
  const etag = headers["etag"];
  const bytes = Number(headers["content-length"] ?? "0");
  return etag === undefined ? { key, bytes } : { key, bytes, etag };
};

/** Gathers one part's bytes, hashing each chunk as it comes instead of 16 MiB at a stretch. */
const fillingPart = (number: number) => {
  const buffer = new Uint8Array(PART_BYTES);
  const digest = digester();
  let size = 0;
  return {
    /** Takes what fits of `chunk` and returns the rest. */
    add: (chunk: Uint8Array) => {
      const taken = chunk.subarray(0, PART_BYTES - size);
      buffer.set(taken, size);
      digest.update(taken);
      size += taken.length;
      return chunk.subarray(taken.length);
    },
    isFull: () => size === PART_BYTES,
    finish: (): Part => ({
      number,
      body: buffer.subarray(0, size),
      sha256: digest.finish().sha256,
    }),
  };
};

const tagged = (written: Written, etag: string | undefined): Written =>
  etag === undefined ? written : { ...written, etag };
