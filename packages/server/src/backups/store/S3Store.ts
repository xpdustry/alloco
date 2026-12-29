import { Bytes, Ids } from "@alloco/contract";
import * as Bounded from "@alloco/core/fibers/Bounded.ts";
import * as S3 from "@distilled.cloud/s3";
import * as Category from "@distilled.cloud/s3/Category";
import { Credentials } from "@distilled.cloud/s3/Credentials";
import { Endpoint } from "@distilled.cloud/s3/Endpoint";
import * as Retry from "@distilled.cloud/s3/Retry";
import { upload, type UploadError } from "@distilled.cloud/s3/Upload";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";

import {
  type Body,
  type Destination,
  digested,
  isBucket,
  type ObjectInfo,
  prefixed,
  requireKey,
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
const PARTS_AT_ONCE = 2;
/** Names the upload that wrote an object, in the object's metadata. */
const UPLOAD_NAME = "alloco-upload";
const UPLOADS_AT_ONCE = 2;

const IDLE = Duration.minutes(1);
/** One attempt at one request: four parts may share a 5 Mbit/s uplink. */
const REQUEST = Duration.minutes(2);
/** One attempt at a request that sends no body, such as a listing. */
const BARE_REQUEST = Duration.seconds(30);
const CALL = Duration.minutes(5);
/** A full 160 GiB archive at 1 MB/s. */
const UPLOAD = Duration.days(2);
/** How far the bucket's clock may be from ours. */
const CLOCK_SKEW = Duration.hours(1);

/** An organisation names its own endpoint, which may answer anything at all. */
const MAX_ANSWER_BYTES = 2 * 1024 * 1024;
const MAX_ERROR_BYTES = 64 * 1024;

/** The cause of a request that got no answer twice: a bucket that hangs would hold up the others. */
const SILENT = new Error("no answer");
const isSilent = (error: unknown) =>
  HttpClientError.isHttpClientError(error) && error.reason.cause === SILENT;

/** What a proxy before the bucket answers with a page of its own, though another try may do. */
const isPassing = (status: number) => status === 408 || status === 429;

/** Gives a failing bucket about half a minute to recover. */
const RETRIES: Retry.Options = {
  while: (error) =>
    (Category.isTransientError(error) && !isSilent(error)) ||
    (HttpClientError.isHttpClientError(error) &&
      error.reason._tag === "StatusCodeError" &&
      isPassing(error.reason.response.status)) ||
    (Predicate.isTagged(error, "UnknownAwsError") &&
      Predicate.hasProperty(error, "status") &&
      Number(error.status) >= 500),
  backoff: { baseMs: 1000, factor: 2, capMs: 16_000, maxRetries: 5, jitterMs: 500 },
};

type Failure =
  | UploadError
  | S3.HeadObjectError
  | S3.GetObjectError
  | S3.DeleteObjectError
  | S3.ListObjectsV2Error
  | S3.ListMultipartUploadsError
  | S3.AbortMultipartUploadError;

/** Only what S3 has a field for: an endpoint may be anything, and a tenant reads this. */
const detailOf = (error: Failure) => {
  if (error._tag === "NoSuchBucket") return "the bucket does not exist";
  if (error._tag === "ParseError") return "the bucket's answer is not one of S3's";
  if (error._tag === "HttpClientError") {
    const { description, cause } = error.reason;
    return cause instanceof Error && cause !== SILENT
      ? `${description}: ${cause.message}`
      : `${description}`;
  }
  const code = error._tag === "UnknownAwsError" ? (error.code ?? error.status) : error._tag;
  return `${code}: ${Str.slice(0, 256)(error.message ?? "")}`;
};

/** Buckets quote an ETag or not, and may mark it as weak (RFC 9110 §8.8.3). */
const bareTag = (etag: string) => etag.trim().replace(/^(?:W\/)?"(.*)"$/u, "$1");

const failed =
  (operation: string, key: string) =>
  (error: Failure): BackupNotFound | BackupStoreError =>
    error._tag === "NoSuchKey" || error._tag === "NotFound"
      ? BackupNotFound.make({ key })
      : BackupStoreError.make({
          operation,
          key,
          detail: detailOf(error),
        });

/** The client signs without a digest of the body: with this the bucket refuses a damaged part. */
const withMd5 = (request: HttpClientRequest.HttpClientRequest) =>
  request.body._tag === "Uint8Array"
    ? HttpClientRequest.setHeader(
        request,
        "content-md5",
        new Bun.CryptoHasher("md5").update(request.body.body).digest("base64"),
      )
    : request;

/** One of S3's results, or an error, from its start to its own end. */
const WHOLE_XML =
  /^\s*(?:<\?xml[^>]*\?>\s*)?<((?:\w+:)?(?:\w+Result|Error))(?:\s[^>]*)?(?:\/>|>.*<\/\1>)\s*$/su;

/**
 * Reads an answer whole. The client library takes one cut short, or a proxy's page, for an empty
 * listing, and every backup in the bucket would count as missing. Of an error too large, the start says what S3 has to say. */
const whole = Effect.fnUntraced(function* (response: HttpClientResponse.HttpClientResponse) {
  const { request, status, headers } = response;
  if (request.method === "HEAD" || status === 204) return response;
  const failed = status >= 300;
  const limit = failed ? MAX_ERROR_BYTES : MAX_ANSWER_BYTES;
  const chunks: Array<Uint8Array> = [];
  let bytes = 0;
  yield* Bounded.eachWhile(response.stream, (chunk) =>
    Effect.sync(() => {
      chunks.push(chunk.subarray(0, limit - bytes));
      bytes += chunk.length;
      return bytes <= limit;
    }),
  );
  const body = Buffer.concat(chunks);
  const saysXml = request.method === "GET" || request.method === "POST";
  const wrong =
    bytes > limit
      ? `the bucket's answer is larger than ${Bytes.format(limit)}`
      : saysXml && !WHOLE_XML.test(body.toString())
        ? "the bucket's answer is not a whole one of S3's"
        : undefined;
  if (isPassing(status) && !WHOLE_XML.test(body.toString())) {
    const description = `the bucket answered HTTP ${status}`;
    const reason = new HttpClientError.StatusCodeError({ request, response, description });
    return yield* new HttpClientError.HttpClientError({ reason });
  }
  if (!failed && wrong !== undefined) {
    // Not a `TransportError`: the bucket would only say the same again.
    const reason = new HttpClientError.DecodeError({ request, response, description: wrong });
    return yield* new HttpClientError.HttpClientError({ reason });
  }
  return HttpClientResponse.fromWeb(request, new Response(body, { status, headers }));
});

/** Bounds each request. A download's body `streams`: its reader bounds that. */
const bounded = (client: HttpClient.HttpClient, streams: boolean) =>
  HttpClient.transform(client, (answer, request) => {
    const bare = request.body._tag === "Empty";
    const asked = answer.pipe(
      Effect.filterOrElse((response) => streams && response.status < 300, whole),
      Effect.timeoutOrElse({
        duration: bare ? BARE_REQUEST : REQUEST,
        orElse: () =>
          S3Reach.failure(request, "the bucket did not answer in time", bare ? SILENT : undefined),
      }),
    );
    return Bounded.retry(asked, { times: 1, while: isSilent });
  });

export const make = Effect.gen(function* () {
  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.mapRequest(withMd5));
  const requests = bounded(client, false);
  const downloads = bounded(client, true);
  const uploads = yield* Semaphore.make(UPLOADS_AT_ONCE);

  const objectOf = Effect.fnUntraced(function* (destination: Bucket, key: string) {
    const { bucket, endpoint, prefix } = destination;
    yield* requireKey(key);
    if (prefix !== "") yield* requireKey(prefix.replace(/\/$/u, ""));
    const url = URL.parse(endpoint);
    if (url === null || !/^https?:$/u.test(url.protocol) || url.pathname !== "/") {
      return yield* BackupDestinationInvalid.make({
        detail: "an S3 endpoint is an http(s) origin with no path",
      });
    }
    if (!isBucket(bucket)) {
      return yield* BackupDestinationInvalid.make({ detail: `invalid bucket name: ${bucket}` });
    }
    return { Bucket: bucket, Key: prefixed(prefix, key) };
  });

  const ask =
    (operation: string, key: string, destination: Bucket, duration = CALL, http = requests) =>
    <A, E extends Failure>(effect: Effect.Effect<A, E, Credentials | HttpClient.HttpClient>) =>
      effect.pipe(
        Effect.mapError(failed(operation, key)),
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.provideService(
          Endpoint,
          Effect.sync(() => new URL(destination.endpoint).origin),
        ),
        Effect.provideService(
          Credentials,
          Effect.succeed({
            accessKeyId: Redacted.make(destination.credentials.accessKeyId),
            secretAccessKey: destination.credentials.secretAccessKey,
            sessionToken: undefined,
            region: destination.region,
          }),
        ),
        Effect.provideService(Retry.Retry, RETRIES),
        Effect.timeoutOrElse({
          duration,
          orElse: () =>
            BackupStoreError.make({
              operation,
              key,
              detail: `the bucket took longer than ${Duration.format(duration)}`,
            }),
        }),
      );

  /** Every unfinished upload of an object whose key starts with `prefix`. */
  const unfinished = Effect.fn("S3Store.unfinished")(function* (Bucket: string, Prefix: string) {
    const found: Array<S3.MultipartUpload> = [];
    let marker: Pick<S3.ListMultipartUploadsRequest, "KeyMarker" | "UploadIdMarker"> = {};
    const seen = new Set<string>();
    let isLast = false;
    while (!isLast) {
      const page: S3.ListMultipartUploadsOutput = yield* S3.listMultipartUploads({
        Bucket,
        Prefix,
        ...marker,
      });
      found.push(...(page.Uploads ?? []));
      const next = { KeyMarker: page.NextKeyMarker, UploadIdMarker: page.NextUploadIdMarker };
      const { KeyMarker = "", UploadIdMarker = "" } = next;
      const name = `${KeyMarker} ${UploadIdMarker}`;
      // A bucket that names no next page, or one it named before, would go on for good.
      isLast = page.IsTruncated !== true || KeyMarker === "" || seen.has(name);
      seen.add(name);
      marker = next;
    }
    return found;
  });

  /** Aborts what uploads of `key` cut short by a crash left: the bucket charges for their parts. */
  const abortUploads = Effect.fn("S3Store.abortUploads")(
    function* (destination: Bucket, key: string) {
      const { Bucket, Key } = yield* objectOf(destination, key);
      for (const found of yield* unfinished(Bucket, Key)) {
        if (found.Key !== Key || found.UploadId === undefined) continue;
        yield* S3.abortMultipartUpload({ Bucket, Key, UploadId: found.UploadId });
      }
    },
    (aborting, destination, key) =>
      aborting.pipe(
        Effect.catchTags({ BackupDestinationInvalid: () => Effect.void }),
        ask("abort uploads", key, destination),
        Effect.catch((error) =>
          Effect.logWarning("the bucket kept a backup's unfinished uploads", error),
        ),
      ),
  );

  const stat = Effect.fn("S3Store.stat")(function* (destination: Bucket, key: string) {
    const object = yield* objectOf(destination, key);
    return yield* S3.headObject(object).pipe(ask("head", key, destination));
  });

  const head = (destination: Bucket, key: string) =>
    stat(destination, key).pipe(
      Effect.map(({ ContentLength: bytes = 0 }) => Option.some<ObjectInfo>({ key, bytes })),
      Effect.catchTags({ BackupNotFound: () => Effect.succeedNone }),
    );

  const put = Effect.fn("S3Store.put")(
    function* <E>(
      destination: Bucket,
      key: string,
      body: Body<E>,
      sha256?: string,
    ): Effect.fn.Return<
      Written,
      E | BackupStoreError | BackupNotFound | BackupCorrupt | BackupDestinationInvalid
    > {
      const object = yield* objectOf(destination, key);
      const { stream, seen } = digested(key, body, sha256 === undefined ? undefined : { sha256 });
      // The upload fails with its body, before the bucket has an object to show for it.
      let unread: Option.Option<E | BackupCorrupt> = Option.none();
      const read = Stream.tapError(stream, (error) =>
        Effect.sync(() => {
          unread = Option.some(error);
        }),
      );
      yield* abortUploads(destination, key);
      const name = yield* Ids.nonce;
      const { ETag: etag } = yield* upload(
        { ...object, Body: read, Metadata: { [UPLOAD_NAME]: name } },
        { partSize: PART_BYTES, queueSize: PARTS_AT_ONCE },
      ).pipe(
        ask("put", key, destination, UPLOAD),
        Effect.catch(
          Effect.fnUntraced(function* (error) {
            if (Option.isSome(unread)) return yield* Effect.fail(unread.value);
            // The bucket may have stored the object, and its last answer was lost.
            const stored = yield* Effect.option(stat(destination, key));
            const found = Option.getOrElse(stored, (): S3.HeadObjectOutput => ({}));
            const ours = found.Metadata?.[UPLOAD_NAME] === name;
            return ours && found.ContentLength === seen.written?.bytes ? found : yield* error;
          }),
        ),
      );
      if (seen.written === undefined) {
        return yield* Effect.die("the archive was not read to its end");
      }
      return { ...seen.written, etag };
    },
    (putting) => uploads.withPermit(putting),
  );

  const get = (destination: Bucket, key: string) => {
    const lost = (detail: string) => BackupStoreError.make({ operation: "get", key, detail });
    return Stream.unwrap(
      Effect.gen(function* () {
        const object = yield* objectOf(destination, key);
        const { Body = Stream.empty } = yield* S3.getObject(object).pipe(
          ask("get", key, destination, CALL, downloads),
        );
        return Body.pipe(
          Stream.mapError((error) => lost(error.message)),
          Stream.timeoutOrElse({
            duration: IDLE,
            orElse: () => Stream.fail(lost("the download stalled")),
          }),
        );
      }),
    );
  };

  const remove = Effect.fn("S3Store.remove")(function* (destination: Bucket, key: string) {
    const object = yield* objectOf(destination, key);
    yield* abortUploads(destination, key);
    yield* S3.deleteObject(object).pipe(
      ask("delete", key, destination),
      Effect.catchTags({ BackupNotFound: () => Effect.void }),
    );
  });

  const list = Effect.fn("S3Store.list")(function* (destination: Bucket, prefix = "") {
    const base = prefixed(destination.prefix, "").length;
    const pages = yield* S3.listObjectsV2
      .pages({ Bucket: destination.bucket, Prefix: prefixed(destination.prefix, prefix) })
      .pipe(Stream.runCollect, ask("list", prefix, destination));
    // The library stops at a page that does not say where the next one is, or names itself.
    if (Arr.some(Arr.takeRight(pages, 1), ({ IsTruncated }) => IsTruncated === true)) {
      const detail = "the bucket never finished its listing";
      return yield* BackupStoreError.make({ operation: "list", key: prefix, detail });
    }
    return Arr.map(
      Arr.flatMap(pages, ({ Contents }) => Contents ?? []),
      ({ Key = "", Size: bytes = 0 }): ObjectInfo => ({ key: Key.slice(base), bytes }),
    );
  });

  /**
   * Aborts the uploads that `owns` and that no process can still be sending, as each is given up on
   * after `UPLOAD`. The bucket charges for their parts, and lists them nowhere people look.
   */
  const sweepUploads = Effect.fn("S3Store.sweepUploads")(
    function* (destination: Bucket, owns: (key: string) => boolean) {
      const { bucket: Bucket, prefix } = destination;
      const base = prefixed(prefix, "");
      const now = yield* Clock.currentTimeMillis;
      const before = now - Duration.toMillis(UPLOAD) - Duration.toMillis(CLOCK_SKEW);
      const swept: Array<string> = [];
      for (const { Key = "", UploadId, Initiated } of yield* unfinished(Bucket, base)) {
        const key = Key.slice(base.length);
        // The client library gives an empty text for an empty tag, and an invalid date for a wrong one.
        const abandoned = Initiated instanceof Date && Initiated.getTime() < before;
        if (!Key.startsWith(base) || !owns(key) || !abandoned || UploadId === undefined) continue;
        yield* S3.abortMultipartUpload({ Bucket, Key, UploadId }).pipe(
          Effect.catchTags({ NoSuchUpload: () => Effect.void }),
        );
        swept.push(key);
      }
      return swept;
    },
    (sweeping, destination) => ask("sweep uploads", "", destination)(sweeping),
  );

  /** The bucket checked each part as it came: what is left is whether it still has that object. */
  const verify = Effect.fn("S3Store.verify")(function* (
    destination: Bucket,
    key: string,
    written: Written,
  ) {
    const { ContentLength = 0, ETag } = yield* stat(destination, key);
    const { bytes, etag } = written;
    const sameTag = etag === undefined || ETag === undefined || bareTag(ETag) === bareTag(etag);
    if (ContentLength === bytes && sameTag) return;
    return yield* BackupCorrupt.make({
      key,
      expected: `${bytes} bytes, ETag ${etag ?? "unnamed"}`,
      actual: `${ContentLength} bytes, ETag ${ETag ?? "unnamed"}`,
    });
  });

  return { put, get, head, remove, list, sweepUploads, verify };
});
