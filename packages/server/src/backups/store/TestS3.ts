/** In-memory S3 stub server on 127.0.0.1 that validates SigV4 signatures, `Content-MD5` and S3 multipart rules for tests. */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- S3's part ETags are MD5, which Effect's crypto does not offer.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the bucket serves raw requests, below the client the store signs with.
import * as NodeHttp from "node:http";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- a raw response takes a body as fast as its client reads it only from one of these.
import * as NodeStream from "node:stream";

import * as SigV4 from "@distilled.cloud/s3/SigV4";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";

import type { Destination } from "./BackupDestination.ts";

export const CREDENTIALS = {
  accessKeyId: "AKIAIOSFODNN7EXAMPLE",
  secretAccessKey: Redacted.make("wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"),
};

export interface Stub {
  readonly endpoint: string;
  readonly objects: Map<string, Uint8Array>;
  readonly uploads: Map<string, Upload>;
  readonly requests: Array<string>;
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

interface Upload {
  readonly key: string;
  /** As the bucket lists it. */
  readonly initiated?: string;
  readonly metadata?: Readonly<{ [name: string]: string }>;
  readonly parts: Map<number, { readonly etag: string; readonly body: Uint8Array }>;
}

const signedCorrectly = (request: NodeHttp.IncomingMessage) => {
  const authorization = String(request.headers["authorization"] ?? "");
  const names = /SignedHeaders=([^,]+)/u.exec(authorization)?.[1]?.split(";") ?? [];
  const headers = Object.fromEntries(
    Arr.map(
      Arr.filter(names, (name) => name !== "host" && name !== "x-amz-date"),
      (name) => [name, String(request.headers[name] ?? "")],
    ),
  );
  return Effect.map(
    SigV4.sign({
      method: request.method,
      url: `http://${request.headers["host"] ?? ""}${request.url ?? ""}`,
      headers,
      ...CREDENTIALS,
      service: "s3",
      region: "us-east-1",
      datetime: String(request.headers["x-amz-date"] ?? ""),
    }),
    (signed) => signed.headers["authorization"] === authorization,
  );
};

export interface Reply {
  readonly status: number;
  /** A stream is sent as fast as the client reads it. */
  readonly body?: Uint8Array | string | Stream.Stream<Uint8Array>;
  readonly headers?: Readonly<{ [name: string]: string }>;
}

interface Call {
  readonly method: string;
  readonly key: string;
  readonly params: URLSearchParams;
  readonly body: Uint8Array;
  readonly metadata: Readonly<{ [name: string]: string }>;
}

const listing = (tag: string, entries: ReadonlyArray<string>): Reply => ({
  status: 200,
  body: `<${tag}><IsTruncated>false</IsTruncated>${Arr.join(entries, "")}</${tag}>`,
});

export const s3Error = (status: number, code: string): Reply => ({
  status,
  body: `<Error><Code>${code}</Code><Message>${code}</Message></Error>`,
});

const md5 = (bytes: Uint8Array, encoding: "hex" | "base64") =>
  NodeCrypto.createHash("md5").update(bytes).digest(encoding);

/** A plain view of `chunks` joined: a part is megabytes, so it is not copied once more. */
const joined = (chunks: ReadonlyArray<Uint8Array>) => {
  const { buffer, byteOffset, byteLength } = Buffer.concat(chunks);
  return new Uint8Array(buffer, byteOffset, byteLength);
};

/** The parts `manifest` names, in its order, or `undefined` if one is not as it came in. */
const partsOf = (upload: Upload, manifest: string) => {
  const named = manifest.matchAll(/<PartNumber>(\d+)<\/PartNumber>|<ETag>([^<]*)<\/ETag>/gu);
  const numbers: Array<number> = [];
  const etags: Array<string> = [];
  for (const [, number, etag] of named) {
    if (number !== undefined) numbers.push(Number(number));
    if (etag !== undefined) etags.push(etag.replaceAll("&quot;", '"'));
  }
  const parts = Arr.map(numbers, (number) => upload.parts.get(number));
  const whole = parts.every((part, index) => part !== undefined && part.etag === etags[index]);
  return whole ? Arr.flatMap(parts, (part) => (part === undefined ? [] : [part.body])) : undefined;
};

const bucketOf = () => {
  const objects = new Map<string, Uint8Array>();
  const uploads = new Map<string, Upload>();
  /** Of the objects that came in as requests. */
  const metadataOf = new WeakMap<Uint8Array, Readonly<{ [name: string]: string }>>();
  const store = (
    key: string,
    body: Uint8Array,
    metadata: Readonly<{ [name: string]: string }> = {},
  ) => {
    objects.set(key, body);
    metadataOf.set(body, metadata);
  };
  const multipart = ({ method, key, params, body, metadata }: Call): Reply | undefined => {
    const uploadId = params.get("uploadId");
    if (method === "POST" && params.has("uploads")) {
      const id = NodeCrypto.randomUUID();
      uploads.set(id, { key, metadata, parts: new Map() });
      return {
        status: 200,
        body: `<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`,
      };
    }
    if (method === "GET" && params.has("uploads")) {
      const found = Arr.filter([...uploads], ([, upload]) =>
        upload.key.startsWith(params.get("prefix") ?? ""),
      );
      return listing(
        "ListMultipartUploadsResult",
        Arr.map(
          found,
          ([id, { key, initiated }]) =>
            `<Upload><Key>${key}</Key><UploadId>${id}</UploadId>${initiated === undefined ? "" : `<Initiated>${initiated}</Initiated>`}</Upload>`,
        ),
      );
    }
    if (uploadId === null) return undefined;
    const upload = uploads.get(uploadId);
    if (upload === undefined || upload.key !== key) return s3Error(404, "NoSuchUpload");
    if (method === "PUT") {
      const etag = `"${md5(body, "hex")}"`;
      upload.parts.set(Number(params.get("partNumber")), { etag, body });
      return { status: 200, headers: { etag } };
    }
    if (method !== "POST") {
      uploads.delete(uploadId);
      return { status: 204 };
    }
    const parts = partsOf(upload, new TextDecoder().decode(body));
    if (parts === undefined || parts.length === 0) return s3Error(400, "InvalidPart");
    const whole = joined(parts);
    store(key, whole, upload.metadata);
    uploads.delete(uploadId);
    const etag = `&quot;${md5(whole, "hex")}&quot;`;
    return {
      status: 200,
      body: `<CompleteMultipartUploadResult><ETag>${etag}</ETag></CompleteMultipartUploadResult>`,
    };
  };
  const simple = ({ method, key, params, body, metadata }: Call): Reply => {
    if (method === "DELETE") {
      objects.delete(key);
      return { status: 204 };
    }
    if (method === "PUT") {
      store(key, body, metadata);
      return { status: 200, headers: { etag: `"${md5(body, "hex")}"` } };
    }
    if (params.get("list-type") === "2") {
      const found = Arr.filter([...objects], ([key]) => key.startsWith(params.get("prefix") ?? ""));
      return listing(
        "ListBucketResult",
        Arr.map(
          found.toSorted(([a], [b]) => (a < b ? -1 : 1)),
          ([key, { length }]) => `<Contents><Key>${key}</Key><Size>${length}</Size></Contents>`,
        ),
      );
    }
    const found = objects.get(key);
    if (found === undefined) return s3Error(404, "NoSuchKey");
    return {
      status: 200,
      headers: {
        "content-length": String(found.length),
        etag: `W/"${md5(found, "hex")}"`,
        ...metadataOf.get(found),
      },
      body: method === "HEAD" ? "" : found,
    };
  };
  return {
    objects,
    uploads,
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
    params.delete("x-id");
    requests.push(`${request.method} ${key}${params.size > 0 ? `?${params.toString()}` : ""}`);
    if (name !== "backups") {
      return Effect.succeed(s3Error(404, "NoSuchBucket"));
    }
    if (body.length > 0 && request.headers["content-md5"] !== md5(body, "base64")) {
      return Effect.succeed(s3Error(400, "BadDigest"));
    }
    const method = request.method ?? "";
    const metadata = Record.map(
      Record.filter(request.headers, (_, name) => name.startsWith("x-amz-meta-")),
      String,
    );
    return Effect.flatMap(Effect.orDie(signedCorrectly(request)), (signed) =>
      signed
        ? tamper(
            { method, key, params },
            Effect.sync(() => bucket.handle({ method, key, params, body, metadata })),
          )
        : Effect.succeed(s3Error(403, "SignatureDoesNotMatch")),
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
              const { status, headers = {}, body } = reply;
              response.writeHead(status, headers);
              if (!Stream.isStream(body)) return response.end(body);
              return NodeStream.Readable.from(Stream.toAsyncIterable(body))
                .on("error", () => {})
                .pipe(response);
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
  prefix: "node-a",
  credentials: CREDENTIALS,
  ...overrides,
});
