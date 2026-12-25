import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";

import { BackupDestinationInvalid } from "./BackupStoreErrors.ts";

export interface S3Credentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: Redacted.Redacted<string>;
}

export type Destination =
  | { readonly kind: "local"; readonly root: string }
  | {
      readonly kind: "s3";
      readonly endpoint: string;
      readonly region: string;
      readonly bucket: string;
      /** Path style (`<endpoint>/<bucket>/<key>`) for MinIO/Garage/RustFS, or virtual-host style. */
      readonly addressing: "path" | "virtual";
      readonly prefix: string;
      readonly credentials: S3Credentials;
    };

export interface ObjectInfo {
  readonly key: string;
  readonly bytes: number;
  /** The bucket's opaque object version tag (S3 `ETag`), when it names one. */
  readonly etag?: string;
}

export interface Written {
  readonly bytes: number;
  readonly sha256: string;
  /** The S3 `ETag` the bucket gave the object `put` wrote, when it named one. */
  readonly etag?: string;
}

export type Body<E> = Uint8Array | Stream.Stream<Uint8Array, E>;

export const streamOf = <E>(body: Body<E>): Stream.Stream<Uint8Array, E> =>
  body instanceof Uint8Array ? Stream.succeed(body) : body;

const SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/u;
const MAX_KEY_LENGTH = 512;

export const isKey = (key: string) =>
  key.length > 0 &&
  key.length <= MAX_KEY_LENGTH &&
  Arr.every(Str.split(key, "/"), (segment) => SEGMENT.test(segment) && segment !== "..");

const BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/u;

export const isBucket = (name: string) => BUCKET.test(name);

/** Validates `key` as `/`-separated safe path segments (no `.`, `..`, empty, or leading slash) so it stays below the destination root. */
export const segmentsOf = (
  key: string,
): Effect.Effect<ReadonlyArray<string>, BackupDestinationInvalid> =>
  isKey(key)
    ? Effect.succeed(Str.split(key, "/"))
    : Effect.fail(BackupDestinationInvalid.make({ detail: `invalid backup key: ${key}` }));

export const prefixed = (prefix: string, key: string) =>
  prefix === "" ? key : `${Str.endsWith("/")(prefix) ? prefix : `${prefix}/`}${key}`;

export const digester = () => {
  const hash = Crypto.sha256Stream();
  let bytes = 0;
  return {
    update: (chunk: Uint8Array) => {
      hash.update(chunk);
      bytes += chunk.length;
    },
    finish: (): Written => ({ bytes, sha256: hash.digestHex() }),
  };
};
