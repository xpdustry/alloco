// oxlint-disable-next-line effecttsgo/node-builtin-import -- HKDF and HMAC-SHA256 come from Node's OpenSSL; Effect has no stable equivalent.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- O_NOFOLLOW for reading a staged key, which FileSystem does not expose.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the same descriptor-level open, fstat and read, as promises.
import * as NodeFSP from "node:fs/promises";

import { FileMode } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Str from "effect/String";

import { KeyRingCorrupt, StoreError } from "./StoreErrors.ts";

const PRIVATE_FILE = FileMode.of({ owner: { r: true, w: true } });

export type Payload = string | Uint8Array | Redacted.Redacted<string>;

export const KEY_BYTES = 32;
const KEY_TEXT = /^(?<hex>[0-9a-f]{64})\n?$/u;
const { O_NOFOLLOW, O_NONBLOCK, O_RDONLY } = NodeFS.constants;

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

export const lengthPrefixed = (parts: ReadonlyArray<string | Uint8Array>) =>
  Buffer.concat(
    Arr.flatMap(parts, (part) => {
      const bytes = typeof part === "string" ? Buffer.from(part, "utf8") : Buffer.from(part);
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

export const fingerprintOf = (key: Key) => macOf(key, "key-fingerprint", "");

export const parse = (text: string): Key | string => {
  const hex = KEY_TEXT.exec(text)?.groups?.["hex"];
  return hex === undefined
    ? `it does not hold one key as ${KEY_BYTES * 2} lowercase hex digits`
    : keyOf(Buffer.from(hex, "hex"));
};

export const readKey = Effect.fn("KeyFile.readKey")(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  const unreadable = (cause: unknown) => StoreError.make({ operation: "keyring.read", cause });
  if (!(yield* fs.exists(path).pipe(Effect.mapError(unreadable)))) return undefined;
  const text = yield* fs.readFileString(path).pipe(Effect.mapError(unreadable));
  const key = parse(text);
  return typeof key === "string" ? yield* KeyRingCorrupt.make({ path, detail: key }) : key;
});

type Staged = { readonly text: string } | { readonly refused: string } | undefined;

const codeOf = (cause: unknown) =>
  typeof cause === "object" && cause !== null && "code" in cause ? cause.code : undefined;

export const missing = (path: string) =>
  KeyRingCorrupt.make({
    path,
    detail: "it is missing: put back the key this database was sealed with",
  });

// New keys record their fingerprint in SQLite before `master.key` appears, so a key file with no DB fingerprint indicates an empty, truncated, or WAL-less DB.
const orphaned = (path: string) =>
  KeyRingCorrupt.make({
    path,
    detail:
      "it exists but the database records no key: the database is empty, truncated or was copied without its -wal file. Run `alloco recover doctor`, then put the database back (`alloco recover restore-db`); move the key file aside only to start a brand-new installation",
  });

export const verify = (path: string, key: Key | undefined, fingerprint: string) =>
  key === undefined
    ? Effect.fail(missing(path))
    : fingerprintOf(key) === fingerprint
      ? Effect.succeed(key)
      : Effect.fail(
          KeyRingCorrupt.make({ path, detail: "it is not the key this database was sealed with" }),
        );

export const temporariesOf = Effect.fn("KeyFile.temporariesOf")(
  function* (file: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = path.dirname(file);
    const prefix = `${path.basename(file)}.`;
    const entries = yield* fs.readDirectory(directory);
    return Arr.map(
      Arr.filter(entries, (name) => Str.startsWith(prefix)(name) && Str.endsWith(".tmp")(name)),
      (name) => path.join(directory, name),
    );
  },
  Effect.orElseSucceed((): ReadonlyArray<string> => []),
);

// Opens with `O_NOFOLLOW | O_NONBLOCK` so a symlink or FIFO cannot hijack or block staged-key recovery.
const readStaged = (file: string, temporary: string) =>
  Effect.acquireUseRelease(
    Effect.tryPromise({
      try: () => NodeFSP.open(temporary, O_RDONLY | O_NOFOLLOW | O_NONBLOCK),
      catch: (cause): Staged =>
        codeOf(cause) === "ELOOP" ? { refused: "it is a symlink" } : undefined,
    }),
    (handle) =>
      Effect.tryPromise({ try: () => handle.stat(), catch: (): Staged => undefined }).pipe(
        Effect.flatMap((info): Effect.Effect<Staged, Staged> => {
          if (!info.isFile()) return Effect.succeed({ refused: "it is not a regular file" });
          if (!FileMode.isPrivate(info.mode)) {
            return Effect.succeed({
              refused: `it has mode ${FileMode.toOctal(FileMode.fromStat(info.mode))}; expected ${FileMode.toOctal(PRIVATE_FILE)}`,
            });
          }
          return Effect.tryPromise({
            try: () => handle.readFile("utf8"),
            catch: (): Staged => undefined,
          }).pipe(Effect.map((text) => ({ text })));
        }),
      ),
    (handle) =>
      Effect.ignore(
        Effect.tryPromise({ try: () => handle.close(), catch: (): Staged => undefined }),
      ),
  ).pipe(
    Effect.catch(Effect.succeed),
    Effect.flatMap((read) =>
      read !== undefined && "refused" in read
        ? Effect.fail(
            KeyRingCorrupt.make({
              path: file,
              detail: `the staged key ${temporary} was not put in place: ${read.refused}`,
            }),
          )
        : Effect.succeed(read?.text),
    ),
  );

export const stagedFor = Effect.fn("KeyFile.stagedFor")(function* (
  file: string,
  fingerprint: string,
) {
  for (const temporary of yield* temporariesOf(file)) {
    const text = yield* readStaged(file, temporary);
    const key = text === undefined ? undefined : parse(text);
    if (typeof key === "object" && fingerprintOf(key) === fingerprint) return { temporary, key };
  }
  return undefined;
});

/** Verifies that `path` (or its staged temp file from an interrupted init) matches `fingerprint`. Refuses any key file when `fingerprint` is `null`. */
export const checkKeyFile = Effect.fn("KeyFile.checkKeyFile")(function* (
  path: string,
  fingerprint: string | null,
) {
  const key = yield* readKey(path);
  if (fingerprint === null) {
    if (key !== undefined) return yield* orphaned(path);
    return;
  }
  if (key === undefined && (yield* stagedFor(path, fingerprint)) !== undefined) return;
  yield* verify(path, key, fingerprint);
});
