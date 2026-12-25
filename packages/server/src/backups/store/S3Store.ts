import { Ids } from "@alloco/contract";
import * as Bounded from "@alloco/core/fibers/Bounded.ts";
import * as S3 from "@distilled.cloud/s3";
import * as Category from "@distilled.cloud/s3/Category";
import { Credentials } from "@distilled.cloud/s3/Credentials";
import { Endpoint } from "@distilled.cloud/s3/Endpoint";
import * as Retry from "@distilled.cloud/s3/Retry";
import { upload, type UploadError } from "@distilled.cloud/s3/Upload";
import * as Arr from "effect/Array";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";

import {
  type Body,
  type Destination,
  digester,
  isBucket,
  type ObjectInfo,
  prefixed,
  segmentsOf,
  streamOf,
  type Written,
} from "./BackupDestination.ts";
import {
  BackupCorrupt,
  BackupDestinationInvalid,
  BackupNotFound,
  BackupStoreError,
} from "./BackupStoreErrors.ts";
import * as S3Reach from "./S3Reach.ts";

type Bucket = Extract<Destination, { readonly kind: "s3" }>;

/** S3 takes at most 10,000 parts: 16 MiB each allows 160 GiB. */
export const PART_BYTES = 16 * 1024 * 1024;
const UPLOADS_AT_ONCE = 2;
export const PARTS_PER_UPLOAD = 2;
export const PARTS_IN_FLIGHT = UPLOADS_AT_ONCE * PARTS_PER_UPLOAD;

const CLOCK_SKEW = Duration.hours(1);
const MD5_STEP = 1024 * 1024;

/** Names the upload that wrote an object, in the object's metadata. */
const UPLOAD = "alloco-upload";

export interface Limits {
  /** How long one attempt at a request may take, a part's upload included. */
  readonly requestTimeout: Duration.Duration;
  /** How many times to send a request that fails in a way that may pass. */
  readonly attempts: number;
  /** The wait before a second attempt, doubled before each later one. */
  readonly retryDelay: Duration.Duration;
  readonly idleTimeout: Duration.Duration;
  readonly maxErrorBytes: number;
  readonly maxXmlBytes: number;
  /** Multipart uploads older than this are treated as abandoned by `sweepUploads`. */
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

/** Connection failures that may pass. */
const DROPPED: ReadonlySet<unknown> = new Set([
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

const SILENT = new Error("no answer");
const CUT = new Error("cut short");

const isSilent = (error: unknown) =>
  HttpClientError.isHttpClientError(error) && error.reason.cause === SILENT;

type Failure =
  | UploadError
  | S3.HeadObjectError
  | S3.GetObjectError
  | S3.DeleteObjectError
  | S3.ListObjectsV2Error
  | S3.ListMultipartUploadsError
  | S3.AbortMultipartUploadError;

const isFailure = (error: unknown): error is Failure => Predicate.hasProperty(error, "_tag");

const statusOf = (error: Failure) =>
  error._tag === "UnknownAwsError"
    ? error.status
    : error._tag === "HttpClientError"
      ? error.response?.status
      : undefined;

const mayPass = (error: Failure) => {
  const status = statusOf(error);
  if (status !== undefined) {
    return status === 408 || status === 429 || (status >= 500 && status !== 501 && status !== 505);
  }
  if (error._tag === "HttpClientError") {
    const { cause } = error.reason;
    if (cause === CUT) return true;
    return cause instanceof Error && "code" in cause && DROPPED.has(cause.code);
  }
  return error._tag === "ParseError" || Category.isTransientError(error);
};

const detailOf = (error: Failure) => {
  if (error._tag === "ParseError") return "the bucket's answer is not a whole S3 answer";
  const status = statusOf(error);
  if (error._tag === "HttpClientError") {
    if (status !== undefined) return `HTTP ${status}`;
    const { description, cause } = error.reason;
    const why = cause instanceof Error && cause !== SILENT && cause !== CUT ? [cause.message] : [];
    return Arr.join([description ?? "the request failed", ...why], ": ");
  }
  const http = status === undefined ? "" : `HTTP ${status}`;
  const code = error._tag === "UnknownAwsError" ? (error.code ?? "") : error._tag;
  const said = Str.slice(0, 256)(error.message ?? "");
  return Arr.join(Arr.filter([http, code, said], Str.isNonEmpty), ": ");
};

const failed =
  (operation: string, key: string) =>
  (error: Failure): BackupNotFound | BackupStoreError => {
    if (error._tag === "NoSuchKey" || error._tag === "NotFound" || statusOf(error) === 404) {
      return BackupNotFound.make({ key });
    }
    const detail =
      error._tag === "NoSuchBucket"
        ? "the bucket does not exist"
        : error._tag === "NoSuchUpload"
          ? "the multipart upload was aborted before it finished"
          : detailOf(error);
    const transient = isSilent(error) || mayPass(error);
    return BackupStoreError.make({
      operation,
      key,
      detail,
      ...(transient ? { transient } : {}),
    });
  };

/** The bucket checks what it receives against this, whatever checksums it supports. */
const withMd5 = Effect.fnUntraced(function* (request: HttpClientRequest.HttpClientRequest) {
  if (request.body._tag !== "Uint8Array") return request;
  const bytes = request.body.body;
  const hash = new Bun.CryptoHasher("md5");
  for (let at = 0; at < bytes.length; at += MD5_STEP) {
    hash.update(bytes.subarray(at, at + MD5_STEP));
    yield* Effect.yieldNow;
  }
  return HttpClientRequest.setHeader(request, "content-md5", hash.digest("base64"));
});

/** One of S3's results, from its start to its own end. */
const WHOLE_XML =
  /^\s*(?:<\?xml[^>]*\?>\s*)?<((?:\w+:)?(?:\w+Result|Error))(?:\s[^>]*)?(?:\/>|>.*<\/\1>)\s*$/su;

/**
 * Reads an answer whole, within `limits`. The library takes an XML answer cut short for an empty
 * one: an upload that never completed would read as stored, and a full bucket as empty.
 */
const whole = Effect.fnUntraced(function* (
  response: HttpClientResponse.HttpClientResponse,
  { maxErrorBytes, maxXmlBytes }: Limits,
) {
  const { request, status, headers } = response;
  const cut = S3Reach.failure(request, "the bucket's answer was cut short", CUT);
  const cap = status < 300 ? maxXmlBytes : maxErrorBytes;
  const chunks: Array<Uint8Array> = [];
  let size = 0;
  const bare = request.method === "HEAD" || status === 204 || status === 304;
  if (!bare) {
    yield* Bounded.eachWhile(response.stream, (chunk) =>
      Effect.sync(() => {
        chunks.push(chunk.subarray(0, cap - size));
        size += chunk.length;
        return size <= cap;
      }),
    ).pipe(Effect.mapError(() => cut));
  }
  if (size > cap && status < 300) {
    return yield* S3Reach.failure(request, `the answer is larger than ${cap} bytes`);
  }
  const body = Buffer.concat(chunks);
  if (status < 300) {
    if (bare) return response;
    const saysXml = request.method === "GET" || request.method === "POST";
    if (saysXml && !WHOLE_XML.test(body.toString())) return yield* cut;
  }
  const answer = HttpClientResponse.fromWeb(request, new Response(body, { status, headers }));
  if (status < 300 || body.includes("<Error")) return answer;
  // A proxy's page, for one: only its status is worth telling.
  return yield* new HttpClientError.HttpClientError({
    reason: new HttpClientError.StatusCodeError({ request, response: answer }),
  });
});

/** Bounds each request. A bucket that says nothing is asked once more. */
const bounded = (client: HttpClient.HttpClient, limits: Limits, streams: boolean) =>
  client.pipe(
    HttpClient.mapRequestEffect(withMd5),
    HttpClient.transform((answer, request) => {
      const duration =
        request.body._tag === "Empty"
          ? Duration.min(limits.requestTimeout, BARE_TIMEOUT)
          : limits.requestTimeout;
      return answer.pipe(
        Effect.filterOrElse(
          (response) => streams && response.status < 300,
          (response) => whole(response, limits),
        ),
        Effect.timeoutOrElse({
          duration,
          orElse: () =>
            S3Reach.failure(
              request,
              `the bucket did not answer within ${Duration.format(duration)}`,
              SILENT,
            ),
        }),
        Bounded.retry({ times: 1, while: isSilent }),
      );
    }),
  );

export const make = Effect.fn("S3Store.make")(function* (
  overrides: Partial<Limits> = {},
  reach: S3Reach.Reach = S3Reach.make([]),
) {
  const limits: Limits = { ...DEFAULT_LIMITS, ...overrides };
  const client = yield* HttpClient.HttpClient;
  const requests = bounded(client, limits, false);
  const downloads = bounded(client, limits, true);
  const uploading = yield* Semaphore.make(UPLOADS_AT_ONCE);
  const retries = {
    while: (error: unknown) => isFailure(error) && !isSilent(error) && mayPass(error),
    schedule: Schedule.exponential(limits.retryDelay).pipe(
      Schedule.jittered,
      Schedule.upTo({ times: limits.attempts - 1 }),
    ),
  };

  const originOf = Effect.fn("S3Store.originOf")(function* ({ endpoint, bucket }: Bucket) {
    const url = URL.parse(endpoint);
    const detail =
      url === null
        ? `invalid S3 endpoint: ${endpoint}`
        : !/^https?:$/u.test(url.protocol) || url.pathname !== "/"
          ? "an S3 endpoint is an http(s) origin with no path"
          : isBucket(bucket)
            ? reach.refusal(url)
            : `invalid bucket name: ${bucket}`;
    if (url === null || detail !== undefined) {
      return yield* BackupDestinationInvalid.make({ detail: detail ?? "invalid S3 endpoint" });
    }
    return url.origin;
  });

  /** Runs requests to `destination` with its credentials, and its failures as the store's. */
  const ask =
    (operation: string, key: string, destination: Bucket, http = requests) =>
    <A, E extends Failure>(
      effect: Effect.Effect<A, E, Credentials | HttpClient.HttpClient>,
    ): Effect.Effect<A, BackupNotFound | BackupStoreError | BackupDestinationInvalid> =>
      Effect.flatMap(originOf(destination), (origin) =>
        effect.pipe(
          Effect.mapError(failed(operation, key)),
          Effect.provideService(HttpClient.HttpClient, http),
          Effect.provideService(Endpoint, Effect.succeed(origin)),
          Effect.provideService(
            Credentials,
            Effect.succeed({
              accessKeyId: Redacted.make(destination.credentials.accessKeyId),
              secretAccessKey: destination.credentials.secretAccessKey,
              sessionToken: undefined,
              region: destination.region,
            }),
          ),
          Effect.provideService(Retry.Retry, retries),
        ),
      );

  /** As `ask`, for what cannot be missing on its own. */
  const askBucket =
    (operation: string, key: string, destination: Bucket) =>
    <A, E extends Failure>(effect: Effect.Effect<A, E, Credentials | HttpClient.HttpClient>) =>
      Effect.catchTags(ask(operation, key, destination)(effect), {
        BackupNotFound: () =>
          BackupStoreError.make({ operation, key, detail: "the bucket does not exist" }),
      });

  const objectOf = Effect.fn("S3Store.objectOf")(function* (destination: Bucket, key: string) {
    yield* segmentsOf(key);
    if (destination.prefix !== "") yield* segmentsOf(destination.prefix.replace(/\/$/u, ""));
    return { Bucket: destination.bucket, Key: prefixed(destination.prefix, key) };
  });

  const stat = Effect.fn("S3Store.stat")(function* (
    destination: Bucket,
    key: string,
  ): Effect.fn.Return<
    Option.Option<S3.HeadObjectOutput>,
    BackupStoreError | BackupDestinationInvalid
  > {
    const object = yield* objectOf(destination, key);
    return yield* S3.headObject(object).pipe(
      ask("head", key, destination),
      Effect.asSome,
      Effect.catchTags({ BackupNotFound: () => Effect.succeedNone }),
    );
  });

  const head = (destination: Bucket, key: string) =>
    Effect.map(
      stat(destination, key),
      Option.map(({ ContentLength: bytes = 0, ETag: etag }): ObjectInfo =>
        etag === undefined ? { key, bytes } : { key, bytes, etag },
      ),
    );

  const put = Effect.fn("S3Store.put")(function* <E>(
    destination: Bucket,
    key: string,
    body: Body<E>,
    expectedSha256?: string,
  ): Effect.fn.Return<Written, E | BackupStoreError | BackupCorrupt | BackupDestinationInvalid> {
    const object = yield* objectOf(destination, key);
    const name = yield* Ids.nonce;
    const digest = digester();
    let written: Written = { bytes: 0, sha256: "" };
    let unread: Option.Option<E | BackupCorrupt> = Option.none();
    // The upload fails with its body, before the bucket has an object to show for it.
    const checked = Stream.concat(
      Stream.tap(streamOf(body), (chunk) => Effect.sync(() => digest.update(chunk))),
      Stream.fromEffectDrain(
        Effect.suspend(() => {
          written = digest.finish();
          return expectedSha256 === undefined || written.sha256 === expectedSha256
            ? Effect.void
            : BackupCorrupt.make({ key, expected: expectedSha256, actual: written.sha256 });
        }),
      ),
    ).pipe(
      Stream.tapError((error) =>
        Effect.sync(() => {
          unread = Option.some(error);
        }),
      ),
    );
    /** The last answer may be lost after the bucket stored the object. */
    const settled = Effect.fnUntraced(function* (
      error: BackupStoreError | BackupDestinationInvalid,
    ): Effect.fn.Return<
      Pick<S3.HeadObjectOutput, "ETag">,
      E | BackupCorrupt | BackupStoreError | BackupDestinationInvalid
    > {
      if (Option.isSome(unread)) return yield* Effect.fail(unread.value);
      const found = yield* stat(destination, key).pipe(
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
      );
      const ours = found?.Metadata?.[UPLOAD] === name && found.ContentLength === written.bytes;
      return ours ? found : yield* error;
    });
    const { ETag: etag } = yield* upload(
      { ...object, Body: checked, Metadata: { [UPLOAD]: name } },
      { partSize: PART_BYTES, queueSize: PARTS_PER_UPLOAD },
    ).pipe(
      askBucket("put", key, destination),
      Effect.catch(settled),
      Effect.timeoutOrElse({
        duration: limits.uploadTimeout,
        orElse: () =>
          BackupStoreError.make({
            operation: "put",
            key,
            detail: `the bucket upload ran past ${Duration.format(limits.uploadTimeout)}`,
          }),
      }),
      (sending) => (body instanceof Uint8Array ? sending : uploading.withPermit(sending)),
    );
    return etag === undefined ? written : { ...written, etag };
  });

  const get = (destination: Bucket, key: string) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const object = yield* objectOf(destination, key);
        const { Body } = yield* ask("get", key, destination, downloads)(S3.getObject(object));
        const lost = (detail: string) => BackupStoreError.make({ operation: "get", key, detail });
        return (Body ?? Stream.empty).pipe(
          Stream.mapError((error) => lost(error.message)),
          Stream.timeoutOrElse({
            duration: limits.idleTimeout,
            orElse: () =>
              Stream.fail(lost(`the download stalled for ${Duration.format(limits.idleTimeout)}`)),
          }),
        );
      }),
    );

  /** A listing the bucket does not finish says nothing about what it left out. */
  const unfinished = (operation: string, key: string) =>
    BackupStoreError.make({
      operation,
      key,
      detail: "the bucket never finished its listing",
      transient: true,
    });

  /** Every unfinished multipart upload whose object starts with `prefix`. */
  const pending = Effect.fn("S3Store.pending")(function* (destination: Bucket, prefix: string) {
    const found: Array<S3.MultipartUpload> = [];
    const seen = new Set<string>();
    let next: Pick<S3.ListMultipartUploadsRequest, "KeyMarker" | "UploadIdMarker"> | undefined = {};
    while (next !== undefined) {
      const page: S3.ListMultipartUploadsOutput = yield* S3.listMultipartUploads({
        Bucket: destination.bucket,
        Prefix: prefix,
        ...next,
      }).pipe(askBucket("list uploads", prefix, destination));
      found.push(...Arr.filter(page.Uploads ?? [], ({ Key = "" }) => Str.startsWith(prefix)(Key)));
      if (page.IsTruncated !== true) break;
      const { NextKeyMarker: KeyMarker, NextUploadIdMarker: UploadIdMarker } = page;
      const marker = `${KeyMarker ?? ""} ${UploadIdMarker ?? ""}`;
      if (KeyMarker === undefined || seen.has(marker)) {
        return yield* unfinished("list uploads", prefix);
      }
      seen.add(marker);
      next = { KeyMarker, UploadIdMarker };
    }
    return found;
  });

  const abort = (destination: Bucket, key: string, { Key, UploadId }: S3.MultipartUpload) =>
    S3.abortMultipartUpload({
      Bucket: destination.bucket,
      Key: Key ?? "",
      UploadId: UploadId ?? "",
    }).pipe(
      Effect.asVoid,
      Effect.catchTags({ NoSuchUpload: () => Effect.void }),
      askBucket("abort upload", key, destination),
    );

  const remove = Effect.fn("S3Store.remove")(function* (destination: Bucket, key: string) {
    const object = yield* objectOf(destination, key);
    // The caller forgets this key once it is removed, and `sweepUploads` goes by what it remembers.
    // A bucket that refuses to list or abort uploads still gets its object removed.
    yield* pending(destination, object.Key).pipe(
      Effect.flatMap((uploads) =>
        Effect.forEach(
          Arr.filter(uploads, ({ Key }) => Key === object.Key),
          (found) => abort(destination, key, found),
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
    yield* S3.deleteObject(object).pipe(
      ask("delete", key, destination),
      Effect.catchTags({ BackupNotFound: () => Effect.void }),
    );
  });

  const list = Effect.fn("S3Store.list")(function* (destination: Bucket, prefix = "") {
    const base = prefixed(destination.prefix, "").length;
    const Prefix = prefixed(destination.prefix, prefix);
    const pages = yield* S3.listObjectsV2
      .pages({ Bucket: destination.bucket, Prefix })
      .pipe(Stream.runCollect, askBucket("list", Prefix, destination));
    // The library stops at a page that leads back to itself.
    if (Arr.some(Arr.takeRight(pages, 1), ({ IsTruncated }) => IsTruncated === true)) {
      return yield* unfinished("list", Prefix);
    }
    return Arr.map(
      Arr.flatMap(pages, ({ Contents }) => Contents ?? []),
      ({ Key = "", Size: bytes = 0 }): ObjectInfo => ({
        key: Str.slice(base)(Key),
        bytes,
      }),
    );
  });

  /**
   * Aborts the multipart uploads this node owns (`owns`) under the destination prefix that no
   * process can still be sending: not one of this process's (`busy`), and older than any may run.
   */
  const sweepUploads = Effect.fn("S3Store.sweepUploads")(function* (
    destination: Bucket,
    claims: {
      readonly busy: (key: string) => boolean;
      readonly owns: (key: string) => boolean;
    },
  ) {
    const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
    const staleBefore =
      now - Duration.toMillis(limits.uploadTimeout) - Duration.toMillis(CLOCK_SKEW);
    const base = prefixed(destination.prefix, "");
    const swept: Array<string> = [];
    for (const found of yield* pending(destination, base)) {
      const key = Str.slice(base.length)(found.Key ?? "");
      const begun = found.Initiated instanceof Date ? found.Initiated.getTime() : Number.NaN;
      if (
        !(begun < staleBefore) ||
        found.UploadId === undefined ||
        claims.busy(key) ||
        !claims.owns(key)
      )
        continue;
      yield* abort(destination, key, found);
      swept.push(key);
    }
    return swept;
  });

  return { put, get, head, remove, list, sweepUploads };
});
