// oxlint-disable-next-line effecttsgo/node-builtin-import -- HKDF and HMAC-SHA256 come from Node's OpenSSL; Effect has no stable equivalent.
import * as NodeCrypto from "node:crypto";

import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Redacted from "effect/Redacted";

import { KeyRingCorrupt, StoreError } from "./StoreErrors.ts";

export type Payload = string | Uint8Array | Redacted.Redacted<string>;

export const KEY_BYTES = 32;
const KEY_TEXT = /^(?<hex>[0-9a-f]{64})\n?$/u;

export interface Key {
  readonly master: Buffer;
  readonly mac: Buffer;
}

export const keyOf = (master: Buffer): Key => ({
  master,
  mac: Buffer.from(
    NodeCrypto.hkdfSync("sha256", master, Buffer.alloc(0), "alloco/keyring/hmac", KEY_BYTES),
  ),
});

/** Each part behind its length, so no two lists of parts give the same bytes. */
export const lengthPrefixed = (parts: ReadonlyArray<string | Uint8Array>) =>
  Buffer.concat(
    Arr.flatMap(parts, (part) => {
      const bytes = Buffer.from(part);
      const length = Buffer.alloc(4);
      length.writeUInt32BE(bytes.length);
      return [length, bytes];
    }),
  );

export const macOf = (key: Key, domain: string, payload: Payload) =>
  NodeCrypto.createHmac("sha256", key.mac)
    .update(
      lengthPrefixed([domain, Redacted.isRedacted(payload) ? Redacted.value(payload) : payload]),
    )
    .digest("hex");

/** What the database records of the key that sealed it. */
export const fingerprintOf = (key: Key) => macOf(key, "key-fingerprint", "");

export const parse = (text: string): Key | string => {
  const hex = KEY_TEXT.exec(text)?.groups?.["hex"];
  return hex === undefined
    ? `it does not hold one key as ${KEY_BYTES * 2} lowercase hex digits`
    : keyOf(Buffer.from(hex, "hex"));
};

/** The key in `path`, or `undefined` if there is no such file. */
export const readKey = Effect.fn("KeyFile.readKey")(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  const text = yield* fs.exists(path).pipe(
    Effect.flatMap((found) => (found ? fs.readFileString(path) : Effect.undefined)),
    Effect.mapError((cause) => StoreError.make({ operation: "keyring.read", cause })),
  );
  if (text === undefined) return undefined;
  const key = parse(text);
  return typeof key === "string" ? yield* KeyRingCorrupt.make({ path, detail: key }) : key;
});
