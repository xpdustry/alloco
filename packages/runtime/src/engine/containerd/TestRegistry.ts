import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import { freePort } from "@alloco/core/http/TestPorts.ts";
import * as BunHttpServer from "@effect/platform-bun/BunHttpServer";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { NodeArchitecture } from "../../host/Architecture.ts";
import type * as Oci from "./Oci.ts";

/** Where containerd keeps the content it pulled, which this registry serves again. */
const CONTENT = "/var/lib/containerd/io.containerd.content.v1.content/blobs/sha256";
const MANIFEST = "application/vnd.oci.image.manifest.v1+json";
const INDEX = "application/vnd.oci.image.index.v1+json";
export const CREDENTIALS = { username: "test", password: "test" };
const BASIC = `Basic ${btoa(`${CREDENTIALS.username}:${CREDENTIALS.password}`)}`;
const TOKEN = "Bearer issued";

const Json = Schema.fromJsonString(Schema.Unknown);
const encodeJson = Schema.encodeEffect(Json);

interface LayerBlob {
  readonly digest: string;
  readonly size: number;
  readonly mediaType: string;
}

type Access = "anonymous" | "basic" | "bearer";

const Stored = Schema.fromJsonString(
  Schema.Struct({
    layers: Schema.Array(
      Schema.Struct({ digest: Schema.String, size: Schema.Int, mediaType: Schema.String }),
    ),
    config: Schema.Struct({ digest: Schema.String }),
  }),
);
const StoredIndex = Schema.fromJsonString(
  Schema.Struct({
    manifests: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          digest: Schema.String,
          platform: Schema.optionalKey(Schema.Struct({ architecture: Schema.String })),
        }),
      ),
    ),
  }),
);
const StoredConfig = Schema.fromJsonString(
  Schema.Struct({ rootfs: Schema.Struct({ diff_ids: Schema.Array(Schema.String) }) }),
);
const decodeStoredIndex = Schema.decodeUnknownEffect(StoredIndex);
const decodeStored = Schema.decodeUnknownEffect(Stored);
const decodeStoredConfig = Schema.decodeUnknownEffect(StoredConfig);

/**
 * The layers of an image containerd pulled, by the digest of its manifest or of an index with one
 * for `architecture`, to publish under another config.
 */
export const storedImage = Effect.fnUntraced(function* (digest: string, architecture: string) {
  const fs = yield* FileSystem.FileSystem;
  const read = (each: string) => fs.readFileString(`${CONTENT}/${each.slice(7)}`);
  const found = yield* Effect.flatMap(read(digest), decodeStoredIndex);
  const own = found.manifests?.find(({ platform }) => platform?.architecture === architecture);
  const manifest = yield* Effect.flatMap(read(own?.digest ?? digest), decodeStored);
  const config = yield* Effect.flatMap(read(manifest.config.digest), decodeStoredConfig);
  return { layers: manifest.layers, diffIds: config.rootfs.diff_ids };
}, Effect.orDie);

/** A registry on loopback that serves what it is given, and counts what it is asked. */
export const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const architecture = yield* NodeArchitecture;
  const port = yield* freePort;
  const host = `127.0.0.1:${port}`;
  const blobs = new Map<string, { readonly bytes: Uint8Array; readonly type: string }>();
  const tags = new Map<string, string>();
  const requests: Array<string> = [];

  const put = (bytes: Uint8Array, type: string) => {
    const digest = `sha256:${Crypto.sha256Hex(bytes)}`;
    blobs.set(digest, { bytes, type });
    return { digest, size: bytes.length, mediaType: type };
  };
  const putJson = (document: unknown, type: string) =>
    Effect.map(Effect.orDie(encodeJson(document)), (text) =>
      put(new TextEncoder().encode(text), type),
    );

  /** Publishes an image of `layers` as `name`, whose first path component says who may read it. */
  const publish = Effect.fnUntraced(function* (
    access: Access,
    name: string,
    image: {
      readonly layers: ReadonlyArray<LayerBlob>;
      readonly diffIds: ReadonlyArray<string>;
      readonly config: Oci.ContainerConfig;
    },
  ) {
    const config = yield* putJson(
      {
        os: "linux",
        architecture,
        config: image.config,
        rootfs: { type: "layers", diff_ids: image.diffIds },
      },
      "application/vnd.oci.image.config.v1+json",
    );
    const manifest = yield* putJson(
      { schemaVersion: 2, mediaType: MANIFEST, config, layers: image.layers },
      MANIFEST,
    );
    const index = yield* putJson(
      {
        schemaVersion: 2,
        mediaType: INDEX,
        manifests: [{ ...manifest, platform: { os: "linux", architecture } }],
      },
      INDEX,
    );
    tags.set(`${access}/${name}`, index.digest);
    return {
      ref: `${host}/${access}/${name}:1`,
      index: index.digest,
      manifest: manifest.digest,
    };
  });

  const layer = (tar: Uint8Array) => {
    const blob = put(tar, "application/vnd.oci.image.layer.v1.tar");
    return { layer: blob, diffId: blob.digest };
  };

  const denied = (path: string, authorization: string | undefined) => {
    const access = path.split("/")[2];
    if (access === "basic" && authorization !== BASIC) return `Basic realm="test"`;
    if (access === "bearer" && authorization !== TOKEN) {
      return `Bearer realm="http://${host}/token",service="test"`;
    }
    return undefined;
  };

  const answer = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const { pathname } = new URL(request.url, `http://${host}`);
    const authorization = request.headers["authorization"];
    requests.push(`${request.method} ${pathname}`);
    if (pathname === "/token") {
      return authorization === BASIC
        ? yield* HttpServerResponse.json({ token: "issued" })
        : HttpServerResponse.empty({ status: 401 });
    }
    const challenge = denied(pathname, authorization);
    if (challenge !== undefined) {
      return HttpServerResponse.empty({
        status: 401,
        headers: { "www-authenticate": challenge },
      });
    }
    const [, , access = "", name = "", , wanted = ""] = pathname.split("/");
    const digest = wanted.startsWith("sha256:") ? wanted : (tags.get(`${access}/${name}`) ?? "");
    const own = blobs.get(digest);
    if (own === undefined && digest === "") return HttpServerResponse.empty({ status: 404 });
    const bytes = own?.bytes ?? (yield* fs.readFile(`${CONTENT}/${digest.slice(7)}`));
    const contentType = own?.type ?? "application/octet-stream";
    const headers = {
      "content-type": contentType,
      "docker-content-digest": digest,
      "content-length": String(bytes.length),
    };
    return request.method === "HEAD"
      ? HttpServerResponse.empty({ status: 200, headers })
      : HttpServerResponse.uint8Array(bytes, { contentType, headers });
  }).pipe(Effect.catchCause(() => Effect.succeed(HttpServerResponse.empty({ status: 404 }))));

  yield* Layer.build(
    HttpServer.serve(answer).pipe(
      Layer.provide(BunHttpServer.layer({ port, hostname: "127.0.0.1" })),
    ),
  );
  return { host, publish, layer, requests };
});

export const probedBy = (command: string | null): Oci.ContainerConfig => {
  const second = 1_000_000_000;
  return {
    Healthcheck: {
      Test: command === null ? ["NONE"] : ["CMD-SHELL", command],
      Interval: second / 4,
      Timeout: second,
      Retries: 2,
    },
  };
};
