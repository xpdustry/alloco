/** S3-compatible backup store signed directly with AWS SigV4 (no SDK). Streams uploads in `PART_BYTES` multipart chunks and downloads on the fly. */
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientRequest, type HttpClientResponse } from "effect/http";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";

import * as Crypto from "#crypto/Crypto.ts";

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
const EMPTY_SHA256 = Crypto.sha256Hex(new Uint8Array(0));

export interface Limits {
  readonly requestTimeout: Duration.Duration;
  readonly idleTimeout: Duration.Duration;
  readonly maxErrorBytes: number;
  readonly maxXmlBytes: number;
  /** Maximum total upload duration; multipart uploads older than this are treated as abandoned by `sweepUploads`. */
  readonly uploadTimeout: Duration.Duration;
}

const DEFAULT_LIMITS: Limits = {
  requestTimeout: Duration.minutes(5),
  idleTimeout: Duration.minutes(1),
  maxErrorBytes: 64 * 1024,
  maxXmlBytes: 2 * 1024 * 1024,
  // A full 160 GiB archive at 1 MB/s.
  uploadTimeout: Duration.days(2),
};

// Grace margin for bucket clock skew when judging abandoned multipart uploads.
const CLOCK_SKEW = Duration.hours(1);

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
  readonly headers?: Readonly<Record<string, string>>;
}

const boundedBody = (response: HttpClientResponse.HttpClientResponse, cap: number) =>
  Effect.suspend(() => {
    const chunks: Array<Uint8Array> = [];
    let size = 0;
    return Stream.runForEachWhile(response.stream, (chunk) =>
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

  const request = Effect.fn("S3Store.request")(function* (
    destination: S3,
    target: Target,
    call: Call,
  ) {
    const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
    const body = call.body;
    const query = call.query ?? [];
    const headers = sign({
      method: call.method,
      host: target.host,
      path: target.path,
      query,
      headers: call.headers ?? {},
      payloadSha256: body === undefined ? EMPTY_SHA256 : Crypto.sha256Hex(body),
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

  const timedOut = (operation: string, key: string, what: string) => () =>
    Effect.fail(BackupStoreError.make({ operation, key, detail: `the bucket ${what}` }));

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
          detail: "the multipart upload was aborted before it finished",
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
      });
    }
    return response;
  });

  const send = Effect.fn("S3Store.send")(function* <A>(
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
    }).pipe(
      Effect.timeoutOrElse({
        duration: limits.requestTimeout,
        orElse: timedOut(
          operation,
          key,
          `did not answer within ${Duration.format(limits.requestTimeout)}`,
        ),
      }),
    );
  });

  const bucketMissing = (missing: BackupNotFound) =>
    Effect.fail(
      BackupStoreError.make({
        operation: "bucket",
        key: missing.key,
        detail: "the bucket does not exist",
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
    const buffer = partBuffer(PART_BYTES);
    const etags: Array<string> = [];
    let uploadId: string | undefined;

    const begin = Effect.fn("S3Store.beginUpload")(function* () {
      const answer = yield* execute(
        "create upload",
        { method: "POST", query: [["uploads", ""]] },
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
      return id;
    });

    const uploadPart = Effect.fn("S3Store.uploadPart")(function* (part: Uint8Array) {
      uploadId ??= yield* begin();
      const number = etags.length + 1;
      const response = yield* execute(
        "upload part",
        {
          method: "PUT",
          query: [
            ["partNumber", String(number)],
            ["uploadId", uploadId],
          ],
          body: part,
        },
        Effect.succeed,
      );
      const etag = response.headers["etag"];
      if (etag === undefined) {
        return yield* BackupStoreError.make({
          operation: "upload part",
          key,
          detail: `part ${number} has no ETag`,
        });
      }
      etags.push(etag);
    });

    const complete = Effect.fn("S3Store.completeUpload")(function* (id: string) {
      const parts = Arr.join(
        Arr.map(
          etags,
          (etag, index) => `<Part><PartNumber>${index + 1}</PartNumber><ETag>${etag}</ETag></Part>`,
        ),
        "",
      );
      const answer = yield* execute(
        "complete upload",
        {
          method: "POST",
          query: [["uploadId", id]],
          body: new TextEncoder().encode(
            `<CompleteMultipartUpload>${parts}</CompleteMultipartUpload>`,
          ),
        },
        xml("complete upload", key),
      );
      // S3 can return HTTP 200 with an `<Error>` XML body on CompleteMultipartUpload failure.
      const refused = s3ErrorOf(answer);
      if (refused !== undefined) {
        return yield* BackupStoreError.make({ operation: "complete upload", key, detail: refused });
      }
      return xmlField(answer, "ETag");
    });

    const abort = Effect.suspend(() =>
      uploadId === undefined
        ? Effect.void
        : Effect.ignore(
            execute(
              "abort upload",
              { method: "DELETE", query: [["uploadId", uploadId]] },
              Effect.succeed,
            ),
          ),
    );

    const written = yield* Effect.gen(function* () {
      yield* Stream.runForEach(streamOf(body), (chunk) => {
        digest.update(chunk);
        buffer.add(chunk);
        return Effect.forEach(buffer.full(), uploadPart, { concurrency: 1, discard: true });
      });
      const last = buffer.drain();
      let etag: string | undefined;
      if (uploadId === undefined) {
        const response = yield* execute("put", { method: "PUT", body: last }, Effect.succeed);
        etag = response.headers["etag"];
      } else {
        if (last.length > 0) yield* uploadPart(last);
        etag = yield* complete(uploadId);
      }
      const written = digest.finish();
      return etag === undefined ? written : { ...written, etag };
    }).pipe(
      Effect.timeoutOrElse({
        duration: limits.uploadTimeout,
        orElse: timedOut("put", key, `upload ran past ${Duration.format(limits.uploadTimeout)}`),
      }),
      Effect.onError(() => abort),
    );
    if (expectedSha256 !== undefined && written.sha256 !== expectedSha256) {
      yield* Effect.ignore(execute("delete", { method: "DELETE" }, Effect.succeed));
      return yield* BackupCorrupt.make({ key, expected: expectedSha256, actual: written.sha256 });
    }
    return written;
  });

  const get = (destination: S3, key: string) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const object = yield* fullKey(destination, key);
        const target = yield* targetOf(reach, destination, object);
        const built = yield* request(destination, target, { method: "GET" });
        const response = yield* scopedClient.execute(built).pipe(
          Effect.mapError(failure("get", key)),
          Effect.flatMap((raw) => accepted("get", key, raw)),
          Effect.timeoutOrElse({
            duration: limits.requestTimeout,
            orElse: timedOut(
              "get",
              key,
              `did not answer within ${Duration.format(limits.requestTimeout)}`,
            ),
          }),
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

  const head = Effect.fn("S3Store.head")(function* (destination: S3, key: string) {
    const object = yield* fullKey(destination, key);
    const target = yield* targetOf(reach, destination, object);
    const response = yield* send(
      "head",
      key,
      destination,
      target,
      { method: "HEAD" },
      Effect.succeed,
    ).pipe(Effect.asSome, Effect.catchTags({ BackupNotFound: () => Effect.succeedNone }));
    return Option.map(response, (found): ObjectInfo => {
      const etag = found.headers["etag"];
      const bytes = Number(found.headers["content-length"] ?? "0");
      return etag === undefined ? { key, bytes } : { key, bytes, etag };
    });
  });

  const remove = Effect.fn("S3Store.remove")(function* (destination: S3, key: string) {
    const object = yield* fullKey(destination, key);
    const target = yield* targetOf(reach, destination, object);
    yield* send("delete", key, destination, target, { method: "DELETE" }, Effect.succeed).pipe(
      Effect.catchTags({ BackupNotFound: () => Effect.void }),
    );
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
    const bucket = yield* targetOf(reach, destination, "");
    const base = prefixed(destination.prefix, "");
    const pending: Array<Pending> = [];
    let marker: { readonly key: string; readonly upload: string } | undefined;
    do {
      const query: Array<readonly [string, string]> = [
        ["uploads", ""],
        ["prefix", base],
      ];
      if (marker !== undefined) {
        query.push(["key-marker", marker.key], ["upload-id-marker", marker.upload]);
      }
      const body = yield* send(
        "list uploads",
        base,
        destination,
        bucket,
        { method: "GET", query },
        xml("list uploads", base),
      ).pipe(Effect.catchTags({ BackupNotFound: bucketMissing }));
      const page = parseUploads(body);
      pending.push(...page.uploads);
      marker = page.next;
    } while (marker !== undefined);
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
      const target = yield* targetOf(reach, destination, upload.key);
      yield* send(
        "abort upload",
        key,
        destination,
        target,
        { method: "DELETE", query: [["uploadId", upload.id]] },
        Effect.succeed,
      ).pipe(Effect.catchTags({ BackupNotFound: () => Effect.void }));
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

const partBuffer = (partBytes: number) => {
  let chunks: Array<Uint8Array> = [];
  let size = 0;
  const add = (chunk: Uint8Array) => {
    chunks.push(chunk);
    size += chunk.length;
  };
  const drain = () => {
    const out = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.length;
    }
    chunks = [];
    size = 0;
    return out;
  };
  const full = (): ReadonlyArray<Uint8Array> => {
    const parts: Array<Uint8Array> = [];
    while (size >= partBytes) {
      const joined = drain();
      parts.push(joined.subarray(0, partBytes));
      const left = joined.subarray(partBytes);
      if (left.length > 0) add(left);
    }
    return parts;
  };
  return { add, drain, full };
};
