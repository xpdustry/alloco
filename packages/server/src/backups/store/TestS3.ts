/** In-memory path-style S3 stub server on 127.0.0.1 that validates SigV4 signatures and S3 multipart rules for tests. */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- S3's part ETags are MD5, which Effect's crypto does not offer.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the bucket serves raw requests, below the client the store signs with.
import * as NodeHttp from "node:http";

import { sha256Hex } from "@alloco/core/crypto/Crypto.ts";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Redacted from "effect/Redacted";

import type { Destination } from "./BackupDestination.ts";
import * as S3Signature from "./S3Signature.ts";

export const CREDENTIALS = {
  accessKeyId: "AKIAIOSFODNN7EXAMPLE",
  secretAccessKey: Redacted.make("wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"),
};

/**
 * How a completed multipart upload's ETag is written in its XML answer: quotes as `&quot;` (AWS),
 * as `&#34;` or `&#x22;` (Go's `encoding/xml`, which MinIO uses), or no quotes at all.
 */
export type CompletedTag = "named" | "decimal" | "hex" | "bare";

export interface Stub {
  readonly endpoint: string;
  readonly objects: Map<string, Uint8Array>;
  readonly uploads: Map<string, Upload>;
  readonly requests: Array<string>;
  readonly completed: { tag: CompletedTag };
  readonly connections: { opened: number };
}

/**
 * Stands between the bucket and its clients: gives the reply to send, or `undefined` to drop the
 * connection instead. `answer` lets the bucket act on the request. One that never ends stalls.
 */
export type Tamper = (
  call: Pick<Call, "method" | "key" | "params">,
  answer: Effect.Effect<Reply>,
) => Effect.Effect<Reply | undefined>;

const QUOTES: Record<CompletedTag, string> = {
  named: "&quot;",
  decimal: "&#34;",
  hex: "&#x22;",
  bare: "",
};

interface Upload {
  readonly key: string;
  readonly initiated?: number;
  readonly metadata?: Readonly<Record<string, string>>;
  readonly parts: Map<number, { readonly etag: string; readonly body: Uint8Array }>;
}

const parseAmzDate = (value: string) =>
  Date.UTC(
    Number(value.slice(0, 4)),
    Number(value.slice(4, 6)) - 1,
    Number(value.slice(6, 8)),
    Number(value.slice(9, 11)),
    Number(value.slice(11, 13)),
    Number(value.slice(13, 15)),
  );

const signedCorrectly = (request: NodeHttp.IncomingMessage, url: URL, body: Uint8Array) => {
  const authorization = String(request.headers["authorization"] ?? "");
  const signedNames = /SignedHeaders=([^,]+)/u.exec(authorization)?.[1]?.split(";") ?? [];
  const headers = Object.fromEntries(
    Arr.filter(
      Arr.map(signedNames, (name) => [name, String(request.headers[name] ?? "")] as const),
      ([name]) => name !== "host" && (!name.startsWith("x-amz-") || name.startsWith("x-amz-meta-")),
    ),
  );
  const payload = String(request.headers["x-amz-content-sha256"] ?? "");
  const expected = S3Signature.sign({
    method: request.method ?? "",
    host: String(request.headers["host"] ?? ""),
    path: url.pathname,
    query: [...url.searchParams.entries()],
    headers,
    payloadSha256: payload,
    region: "us-east-1",
    credentials: CREDENTIALS,
    now: parseAmzDate(String(request.headers["x-amz-date"] ?? "")),
  });
  return expected["authorization"] === authorization && payload === sha256Hex(body);
};

const xmlList = (objects: Map<string, Uint8Array>, prefix: string) =>
  `<ListBucketResult><IsTruncated>false</IsTruncated>${Arr.join(
    Arr.map(
      Arr.filter(
        [...objects.entries()].toSorted(([a], [b]) => (a < b ? -1 : 1)),
        ([key]) => key.startsWith(prefix),
      ),
      ([key, bytes]) => `<Contents><Key>${key}</Key><Size>${bytes.length}</Size></Contents>`,
    ),
    "",
  )}</ListBucketResult>`;

export interface Reply {
  readonly status: number;
  readonly body?: Uint8Array | string;
  readonly headers?: Record<string, string>;
}

interface Call {
  readonly method: string;
  readonly key: string;
  readonly params: URLSearchParams;
  /** The `x-amz-meta-*` headers: the bucket keeps them with the object. */
  readonly metadata: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
  readonly at: number;
}

export const s3Error = (status: number, code: string): Reply => ({
  status,
  body: `<Error><Code>${code}</Code><Message>${code}</Message></Error>`,
});

const MIN_PART_BYTES = 5 * 1024 * 1024;

const manifestOf = (body: Uint8Array) =>
  Arr.map([...new TextDecoder().decode(body).matchAll(/<Part>([\s\S]*?)<\/Part>/gu)], (match) => ({
    number: Number(/<PartNumber>(\d+)<\/PartNumber>/u.exec(match[1] ?? "")?.[1] ?? "0"),
    etag: /<ETag>([^<]*)<\/ETag>/u.exec(match[1] ?? "")?.[1] ?? "",
  }));

const md5 = (bytes: Uint8Array) => NodeCrypto.createHash("md5").update(bytes).digest();

/** A plain view of `chunks` joined: a part is megabytes, so it is not copied once more. */
const joined = (chunks: ReadonlyArray<Uint8Array>) => {
  const { buffer, byteOffset, byteLength } = Buffer.concat(chunks);
  return new Uint8Array(buffer, byteOffset, byteLength);
};

/**
 * S3's multipart `ETag`: the MD5 of the parts' MD5s, then `-` and how many parts there are. Each
 * part's own `ETag` is its MD5, taken when it came in.
 */
const multipartTag = (etags: ReadonlyArray<string>) =>
  `"${NodeCrypto.createHash("md5")
    .update(
      Arr.join(
        Arr.map(etags, (etag) => etag.slice(1, -1)),
        "",
      ),
      "hex",
    )
    .digest("hex")}-${etags.length}"`;

const completed = (
  upload: Upload,
  body: Uint8Array,
): Reply | { readonly object: Uint8Array; readonly etag: string } => {
  const manifest = manifestOf(body);
  if (manifest.length === 0) return s3Error(400, "MalformedXML");
  const chosen: Array<{ readonly etag: string; readonly body: Uint8Array }> = [];
  for (const [index, part] of manifest.entries()) {
    const previous = manifest[index - 1];
    if (previous !== undefined && previous.number >= part.number) {
      return s3Error(400, "InvalidPartOrder");
    }
    const stored = upload.parts.get(part.number);
    if (stored === undefined || stored.etag !== part.etag.replaceAll("&quot;", '"')) {
      return s3Error(400, "InvalidPart");
    }
    if (index < manifest.length - 1 && stored.body.length < MIN_PART_BYTES) {
      return s3Error(400, "EntityTooSmall");
    }
    chosen.push(stored);
  }
  return {
    object: joined(Arr.map(chosen, (part) => part.body)),
    etag: multipartTag(Arr.map(chosen, (part) => part.etag)),
  };
};

const xmlUploads = (uploads: Map<string, Upload>, prefix: string) =>
  `<ListMultipartUploadsResult><IsTruncated>false</IsTruncated>${Arr.join(
    Arr.map(
      Arr.filter([...uploads.entries()], ([, upload]) => upload.key.startsWith(prefix)),
      ([id, upload]) =>
        `<Upload><Key>${upload.key}</Key><UploadId>${id}</UploadId>${
          upload.initiated === undefined
            ? ""
            : `<Initiated>${DateTime.formatIso(DateTime.makeUnsafe(upload.initiated))}</Initiated>`
        }</Upload>`,
    ),
    "",
  )}</ListMultipartUploadsResult>`;

type Written = Readonly<Record<string, string>>;

const bucketOf = () => {
  const completedTag: { tag: CompletedTag } = { tag: "named" };
  const objects = new Map<string, Uint8Array>();
  const uploads = new Map<string, Upload>();
  // What each object got when it was written; bytes swapped in `objects` since have none of it.
  const written = new Map<string, { readonly body: Uint8Array; readonly headers: Written }>();
  const store = (key: string, body: Uint8Array, etag: string, metadata: Written = {}) => {
    objects.set(key, body);
    written.set(key, { body, headers: { ...metadata, etag } });
    return etag;
  };
  const headersOf = (key: string, body: Uint8Array): Written => {
    const found = written.get(key);
    return found?.body === body ? found.headers : { etag: `"${md5(body).toString("hex")}"` };
  };
  const multipart = ({ method, key, params, metadata, body, at }: Call): Reply | undefined => {
    const uploadId = params.get("uploadId");
    if (method === "POST" && params.has("uploads")) {
      const id = NodeCrypto.randomUUID();
      uploads.set(id, { key, parts: new Map(), initiated: at, metadata });
      return { status: 200, body: `<Result><UploadId>${id}</UploadId></Result>` };
    }
    if (method === "GET" && params.has("uploads")) {
      return { status: 200, body: xmlUploads(uploads, params.get("prefix") ?? "") };
    }
    if (uploadId === null) return undefined;
    const upload = uploads.get(uploadId);
    if (upload === undefined || upload.key !== key) return s3Error(404, "NoSuchUpload");
    if (method === "PUT") {
      const etag = `"${md5(body).toString("hex")}"`;
      upload.parts.set(Number(params.get("partNumber")), { etag, body });
      return { status: 200, headers: { etag } };
    }
    if (method !== "POST") {
      uploads.delete(uploadId);
      return { status: 204 };
    }
    const done = completed(upload, body);
    if (!("object" in done)) return done;
    const etag = store(key, done.object, done.etag, upload.metadata);
    uploads.delete(uploadId);
    return {
      status: 200,
      body: `<CompleteMultipartUploadResult><ETag>${etag.replaceAll('"', QUOTES[completedTag.tag])}</ETag></CompleteMultipartUploadResult>`,
    };
  };
  const simple = ({ method, key, params, metadata, body }: Call): Reply => {
    if (method === "DELETE") {
      objects.delete(key);
      return { status: 204 };
    }
    if (method === "PUT") {
      const etag = store(key, body, `"${md5(body).toString("hex")}"`, metadata);
      return { status: 200, headers: { etag } };
    }
    if (params.get("list-type") === "2") {
      return { status: 200, body: xmlList(objects, params.get("prefix") ?? "") };
    }
    const found = objects.get(key);
    if (found === undefined) return { status: 404, body: "<Error><Code>NoSuchKey</Code></Error>" };
    return {
      status: 200,
      headers: { ...headersOf(key, found), "content-length": String(found.length) },
      body: method === "HEAD" ? "" : found,
    };
  };
  return {
    objects,
    uploads,
    completed: completedTag,
    handle: (call: Call) => multipart(call) ?? simple(call),
  };
};

export const stubServerWith = Effect.fn("TestS3.stubServerWith")(function* (
  tamper: Tamper = (_call, answer) => answer,
) {
  const bucket = bucketOf();
  const requests: Array<string> = [];
  const connections = { opened: 0 };
  const run = yield* FiberSet.makeRuntime();
  const answer = (request: NodeHttp.IncomingMessage, body: Uint8Array) => {
    const url = new URL(request.url ?? "/", "http://stub");
    const [, name = "", ...rest] = url.pathname.split("/");
    const key = decodeURIComponent(rest.join("/"));
    const params = url.searchParams;
    requests.push(`${request.method} ${key}${params.size > 0 ? `?${params.toString()}` : ""}`);
    if (name !== "backups") {
      return Effect.succeed<Reply>({ status: 404, body: "<Error>NoSuchBucket</Error>" });
    }
    if (!signedCorrectly(request, url, body)) {
      return Effect.succeed<Reply>({ status: 403, body: "<Error>SignatureDoesNotMatch</Error>" });
    }
    const at = parseAmzDate(String(request.headers["x-amz-date"] ?? ""));
    const method = request.method ?? "";
    const metadata: Record<string, string> = {};
    for (const [name, value] of Object.entries(request.headers)) {
      if (name.startsWith("x-amz-meta-")) metadata[name] = String(value);
    }
    return tamper(
      { method, key, params },
      Effect.sync(() => bucket.handle({ method, key, params, metadata, body, at })),
    );
  };
  const server = yield* Effect.acquireRelease(
    Effect.callback<NodeHttp.Server>((resume) => {
      const listening = NodeHttp.createServer((request, response) => {
        const chunks: Array<Buffer> = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => {
          run(
            Effect.map(answer(request, joined(chunks)), (reply) => {
              if (reply === undefined) return request.socket.destroy();
              response.writeHead(reply.status, reply.headers ?? {});
              return response.end(reply.body);
            }),
          );
        });
      });
      listening.on("connection", () => {
        connections.opened += 1;
      });
      listening.listen({ host: "127.0.0.1", port: 0 }, () => resume(Effect.succeed(listening)));
    }),
    (listening) =>
      Effect.callback<void>((resume) => {
        listening.closeAllConnections();
        listening.close(() => resume(Effect.void));
      }),
  );
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  const stub: Stub = {
    endpoint: `http://127.0.0.1:${port}/`,
    objects: bucket.objects,
    uploads: bucket.uploads,
    requests,
    completed: bucket.completed,
    connections,
  };
  return stub;
});

export const stubServer = stubServerWith();

export const s3 = (
  stub: Pick<Stub, "endpoint">,
  overrides: Partial<Extract<Destination, { kind: "s3" }>> = {},
): Destination => ({
  kind: "s3",
  endpoint: stub.endpoint,
  region: "us-east-1",
  bucket: "backups",
  addressing: "path",
  prefix: "node-a",
  credentials: CREDENTIALS,
  ...overrides,
});
