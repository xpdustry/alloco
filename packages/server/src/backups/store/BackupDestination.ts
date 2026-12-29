import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";

import { BackupCorrupt, BackupDestinationInvalid } from "./BackupStoreErrors.ts";

export type Destination =
  | { readonly kind: "local"; readonly root: string }
  | {
      readonly kind: "s3";
      readonly endpoint: string;
      readonly region: string;
      readonly bucket: string;
      readonly prefix: string;
      readonly credentials: {
        readonly accessKeyId: string;
        readonly secretAccessKey: Redacted.Redacted<string>;
      };
    };

export interface ObjectInfo {
  readonly key: string;
  readonly bytes: number;
}

export interface Written {
  readonly bytes: number;
  readonly sha256: string;
  /** What the bucket named the object. */
  readonly etag?: string | undefined;
}

export type Body<E> = Uint8Array | Stream.Stream<Uint8Array, E>;

const SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/u;
const MAX_KEY_LENGTH = 512;

/** `/`-separated safe path segments: no `.`, `..`, empty or hidden one, so it stays below the root. */
export const isKey = (key: string) =>
  key.length <= MAX_KEY_LENGTH &&
  Arr.every(Str.split(key, "/"), (segment) => SEGMENT.test(segment));

const BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/u;

export const isBucket = (name: string) => BUCKET.test(name);

export const requireKey = (key: string) =>
  isKey(key)
    ? Effect.void
    : BackupDestinationInvalid.make({ detail: `invalid backup key: ${key}` });

export const prefixed = (prefix: string, key: string) =>
  prefix === "" ? key : `${Str.endsWith("/")(prefix) ? prefix : `${prefix}/`}${key}`;

/** `body`, failing at its end unless it was `expected`. `written` is set once it was read whole. */
export const digested = <E>(key: string, body: Body<E>, expected?: Partial<Written>) => {
  const hash = Crypto.sha256Stream();
  const seen: { bytes: number; written: Written | undefined } = { bytes: 0, written: undefined };
  const read = Stream.tap(body instanceof Uint8Array ? Stream.succeed(body) : body, (chunk) =>
    Effect.sync(() => {
      hash.update(chunk);
      seen.bytes += chunk.length;
    }),
  );
  const checked = Effect.suspend(() => {
    const { bytes } = seen;
    const sha256 = hash.digestHex();
    const said = (it: Written) => `${it.bytes} bytes, sha256 ${it.sha256}`;
    const wanted = { bytes, sha256, ...expected };
    if (wanted.bytes !== bytes || wanted.sha256 !== sha256) {
      return BackupCorrupt.make({ key, expected: said(wanted), actual: said({ bytes, sha256 }) });
    }
    seen.written = { bytes, sha256 };
    return Effect.void;
  });
  return { seen, stream: Stream.concat(read, Stream.fromEffectDrain(checked)) };
};
