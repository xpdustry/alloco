// oxlint-disable-next-line effecttsgo/node-builtin-import -- AES-256-GCM, HKDF and HMAC-SHA256 come from Node's OpenSSL; Effect has no stable equivalent.
import * as NodeCrypto from "node:crypto";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { CommitCoordinator } from "./Commit.ts";
import {
  fingerprintOf,
  type Key,
  KEY_BYTES,
  keyOf,
  lengthPrefixed,
  macOf,
  type Payload,
  readKey,
} from "./KeyFile.ts";
import * as Preflight from "./Preflight.ts";
import { ReadDb } from "./ReadDb.ts";
import { ReadSql } from "./ReadSql.ts";
import * as Rows from "./Rows.ts";
import { KeyRingCorrupt, SecretDecryptError, StoreError } from "./StoreErrors.ts";
import { WriteDb } from "./WriteDb.ts";
import { WriteSql } from "./WriteSql.ts";

/** What a sealed value is bound to: it opens for the same row, scope and name only. */
export interface Aad {
  readonly table: string;
  readonly rowId: string;
  readonly scope: string;
  readonly keyName: string;
}

const FORMAT = 1;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const DIGEST = /^[0-9a-f]{64}$/u;

const aadBytes = (aad: Aad) => lengthPrefixed([aad.table, aad.rowId, aad.scope, aad.keyName]);

const FingerprintRow = Schema.Struct({ key_fingerprint: Schema.NullOr(Schema.String) });

interface KeyRingOptions {
  readonly path: string;
  /** Uses the existing key without creating one or recording its fingerprint. */
  readonly readOnly?: boolean;
}

/** Creates `file` whole or not at all: a crash never leaves part of a key in it. */
const createKey = Effect.fn("KeyRing.createKey")(
  function* (file: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const master = NodeCrypto.randomBytes(KEY_BYTES);
    const temporary = `${file}.tmp`;
    yield* fs.remove(temporary, { force: true });
    yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* fs.open(temporary, { flag: "wx", mode: Preflight.PRIVATE_FILE });
        yield* fs.chmod(temporary, Preflight.PRIVATE_FILE);
        yield* handle.writeAll(Buffer.from(`${master.toString("hex")}\n`));
        yield* handle.sync;
      }),
    );
    yield* fs.rename(temporary, file);
    yield* Preflight.syncDirectory(path.dirname(file));
    return keyOf(master);
  },
  Effect.mapError((cause) => StoreError.make({ operation: "keyring.write", cause })),
);

/**
 * The key beside the database. A new one is on disk before the database records its fingerprint,
 * so nothing is ever sealed with a key a crash could lose.
 */
const loadKey = Effect.fn("KeyRing.loadKey")(function* ({ path: file, readOnly }: KeyRingOptions) {
  const readDb = yield* ReadDb;
  const commits = yield* CommitCoordinator;
  const { key_fingerprint: recorded } = yield* readDb.read(
    ReadSql.use((sql) => sql`SELECT key_fingerprint FROM installation WHERE singleton = 1`).pipe(
      Rows.one(FingerprintRow),
    ),
  );
  const found = yield* readKey(file);
  const refused = (detail: string) => KeyRingCorrupt.make({ path: file, detail });
  if (found === undefined && (recorded !== null || readOnly === true)) {
    return yield* refused("it is missing: put back the key this database was sealed with");
  }
  const key: Key = found ?? (yield* createKey(file));
  if (recorded === null && readOnly !== true) {
    yield* commits.commit(
      WriteSql.use(
        (sql) =>
          sql`UPDATE installation SET key_fingerprint = ${fingerprintOf(key)} WHERE singleton = 1`,
      ).pipe(Effect.as({ result: undefined })),
    );
  } else if (recorded !== null && fingerprintOf(key) !== recorded) {
    return yield* refused("it is not the key this database was sealed with");
  }
  return key;
});

const make = Effect.fn("KeyRing.make")(function* (options: KeyRingOptions) {
  const path = yield* Path.Path;
  const { filename } = yield* WriteDb;
  if (path.dirname(options.path) !== path.dirname(filename)) {
    return yield* Effect.die(
      `The master key must be next to ${filename}. Move it from ${options.path}.`,
    );
  }
  const key = yield* loadKey(options);

  /** `format (1B) | nonce (12B) | ciphertext | tag (16B)`. */
  const seal = (aad: Aad, plaintext: Redacted.Redacted<string>) =>
    Effect.sync((): Uint8Array => {
      const nonce = NodeCrypto.randomBytes(NONCE_BYTES);
      const cipher = NodeCrypto.createCipheriv("aes-256-gcm", key.master, nonce);
      cipher.setAAD(aadBytes(aad));
      const text = [cipher.update(Redacted.value(plaintext), "utf8"), cipher.final()];
      return Buffer.concat([Buffer.from([FORMAT]), nonce, ...text, cipher.getAuthTag()]);
    });

  const open = (aad: Aad, envelope: Uint8Array) => {
    const raw = Buffer.from(envelope);
    const refused = SecretDecryptError.make({ table: aad.table, rowId: aad.rowId });
    if (raw[0] !== FORMAT || raw.length < 1 + NONCE_BYTES + TAG_BYTES) return Effect.fail(refused);
    return Effect.try({
      try: () => {
        const nonce = raw.subarray(1, 1 + NONCE_BYTES);
        const decipher = NodeCrypto.createDecipheriv("aes-256-gcm", key.master, nonce);
        decipher.setAAD(aadBytes(aad));
        decipher.setAuthTag(raw.subarray(-TAG_BYTES));
        const body = decipher.update(raw.subarray(1 + NONCE_BYTES, -TAG_BYTES));
        return Redacted.make(Buffer.concat([body, decipher.final()]).toString("utf8"));
      },
      catch: () => refused,
    });
  };

  /** A keyed digest, so nobody can guess at one from a stolen database. */
  const hmac = (domain: string, payload: Payload) => Effect.sync(() => macOf(key, domain, payload));

  const hmacMatches = (domain: string, payload: Payload, digest: string) =>
    Effect.sync(
      () =>
        DIGEST.test(digest) &&
        NodeCrypto.timingSafeEqual(
          Buffer.from(digest, "hex"),
          Buffer.from(macOf(key, domain, payload), "hex"),
        ),
    );

  return {
    seal,
    open,
    hmac,
    hmacMatches,
    fingerprint: fingerprintOf(key),
    /** `master.key` as its file holds it, without the newline. */
    masterKey: Redacted.make(key.master.toString("hex")),
  };
});

/** Node master key (`master.key`, 32 random bytes as hex, never rotated). */
export class KeyRing extends Context.Service<KeyRing>()("alloco/store/KeyRing", { make }) {}

export const layer = (options: KeyRingOptions) => Layer.effect(KeyRing, make(options));
