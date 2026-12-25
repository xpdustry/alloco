// oxlint-disable-next-line effecttsgo/node-builtin-import -- AES-256-GCM, HKDF and HMAC-SHA256 come from Node's OpenSSL; Effect has no stable equivalent.
import * as NodeCrypto from "node:crypto";

import { FileMode } from "@alloco/contract";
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
  KEY_BYTES,
  keyOf,
  lengthPrefixed,
  macOf,
  missing,
  type Payload,
  readKey,
  stagedFor,
  temporariesOf,
  verify,
} from "./KeyFile.ts";
import * as Preflight from "./Preflight.ts";
import { ReadDb } from "./ReadDb.ts";
import { ReadSql } from "./ReadSql.ts";
import * as Rows from "./Rows.ts";
import { SecretDecryptError, StoreError } from "./StoreErrors.ts";
import { WriteDb } from "./WriteDb.ts";
import { WriteSql } from "./WriteSql.ts";

const PRIVATE_FILE = FileMode.of({ owner: { r: true, w: true } });

/** Additional authenticated data binding ciphertext to its row, scope (`node` or `org:<id>`), and key name. */
export interface Aad {
  readonly table: string;
  readonly rowId: string;
  readonly scope: string;
  readonly keyName: string;
}

interface Shape {
  /** Encrypts plaintext as `format (1B) | nonce (12B) | ciphertext | tag (16B)`. */
  readonly seal: (aad: Aad, plaintext: Redacted.Redacted<string>) => Effect.Effect<Uint8Array>;
  readonly open: (
    aad: Aad,
    envelope: Uint8Array,
  ) => Effect.Effect<Redacted.Redacted<string>, SecretDecryptError>;
  /** Computes a keyed SHA-256 HMAC hex digest so offline DB backups cannot be brute-forced. */
  readonly hmac: (domain: string, payload: Payload) => Effect.Effect<string>;
  readonly fingerprint: string;
  /** `master.key` as its file holds it, without the newline. */
  readonly masterKey: Redacted.Redacted<string>;
  readonly hmacMatches: (
    domain: string,
    payload: Payload,
    digest: string,
  ) => Effect.Effect<boolean>;
}

/** Node master key (`master.key`, 32 random bytes as hex, never rotated). */
export class KeyRing extends Context.Service<KeyRing, Shape>()("alloco/store/KeyRing") {}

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

const make = Effect.fn("KeyRing.make")(function* (options: KeyRingOptions) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const readDb = yield* ReadDb;
  const commits = yield* CommitCoordinator;
  const file = options.path;
  const directory = path.dirname(file);
  // Preflight already verified directory/file permissions and orphaned keys for this database directory.
  const { filename } = yield* WriteDb;
  if (directory !== path.dirname(filename)) {
    return yield* Effect.die(`The master key must be next to ${filename}. Move it from ${file}.`);
  }
  const unusable = (operation: string) => (cause: unknown) => StoreError.make({ operation, cause });

  const syncDirectory = Preflight.syncDirectory(directory);

  // Write temp -> fsync -> fsync dir so the staged key survives a crash before SQLite records its fingerprint.
  const stage = Effect.fn("KeyRing.stage")(function* () {
    const master = NodeCrypto.randomBytes(KEY_BYTES);
    const temporary = `${file}.${NodeCrypto.randomBytes(6).toString("hex")}.tmp`;
    yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* fs.open(temporary, { flag: "wx", mode: PRIVATE_FILE });
        yield* handle.writeAll(Buffer.from(`${master.toString("hex")}\n`, "utf8"));
        yield* handle.sync;
        yield* fs.chmod(temporary, PRIVATE_FILE);
      }),
    ).pipe(Effect.andThen(syncDirectory), Effect.mapError(unusable("keyring.write")));
    return { key: keyOf(master), temporary };
  });

  // Hard-link -> unlink temp -> fsync dir: `link` refuses to overwrite an existing key file.
  const install = (temporary: string) =>
    fs
      .link(temporary, file)
      .pipe(
        Effect.andThen(fs.remove(temporary, { force: true })),
        Effect.andThen(syncDirectory),
        Effect.mapError(unusable("keyring.write")),
      );

  const temporaries = temporariesOf(file);

  const cleanTemps = temporaries.pipe(
    Effect.flatMap((names) =>
      Effect.forEach(names, (name) => fs.remove(name, { force: true }), {
        concurrency: 1,
        discard: true,
      }),
    ),
    Effect.ignore,
  );

  const recoverStaged = Effect.fn("KeyRing.recoverStaged")(function* (fingerprint: string) {
    const found = yield* stagedFor(file, fingerprint);
    if (found === undefined) return undefined;
    yield* install(found.temporary);
    return found.key;
  });

  const readOnly = options.readOnly === true;
  const { key_fingerprint: fingerprint } = yield* readDb.read(
    ReadSql.use((sql) => sql`SELECT key_fingerprint FROM installation WHERE singleton = 1`).pipe(
      Rows.one(FingerprintRow),
    ),
  );
  const loaded = yield* readKey(file);

  const recorded = Effect.fn("KeyRing.recorded")(function* (fingerprint: string) {
    const found = loaded ?? (readOnly ? undefined : yield* recoverStaged(fingerprint));
    const key = yield* verify(file, found, fingerprint);
    if (!readOnly) yield* cleanTemps;
    return key;
  });

  // Commit fingerprint before linking `master.key`; a crash in between is recovered by `recoverStaged`.
  const fresh = Effect.gen(function* () {
    if (readOnly) return yield* missing(file);
    yield* cleanTemps;
    const staged = yield* stage();
    yield* commits.commit(
      WriteSql.use(
        (sql) =>
          sql`UPDATE installation SET key_fingerprint = ${fingerprintOf(staged.key)} WHERE singleton = 1`,
      ).pipe(Effect.as({ result: undefined })),
    );
    yield* install(staged.temporary);
    return staged.key;
  });

  const key = fingerprint !== null ? yield* recorded(fingerprint) : yield* fresh;

  const seal: Shape["seal"] = (aad, plaintext) =>
    Effect.sync(() => {
      const nonce = NodeCrypto.randomBytes(NONCE_BYTES);
      const cipher = NodeCrypto.createCipheriv("aes-256-gcm", key.master, nonce);
      cipher.setAAD(aadBytes(aad));
      const ciphertext = Buffer.concat([
        cipher.update(Redacted.value(plaintext), "utf8"),
        cipher.final(),
      ]);
      return Buffer.concat([Buffer.from([FORMAT]), nonce, ciphertext, cipher.getAuthTag()]);
    });

  const open: Shape["open"] = (aad, envelope) => {
    const raw = Buffer.from(envelope);
    const refused = SecretDecryptError.make({ table: aad.table, rowId: aad.rowId });
    if (raw[0] !== FORMAT || raw.length < 1 + NONCE_BYTES + TAG_BYTES) {
      return Effect.fail(refused);
    }
    return Effect.try({
      try: () => {
        const decipher = NodeCrypto.createDecipheriv(
          "aes-256-gcm",
          key.master,
          raw.subarray(1, 1 + NONCE_BYTES),
        );
        decipher.setAAD(aadBytes(aad));
        decipher.setAuthTag(raw.subarray(raw.length - TAG_BYTES));
        const body = raw.subarray(1 + NONCE_BYTES, raw.length - TAG_BYTES);
        return Redacted.make(
          Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8"),
        );
      },
      catch: () => refused,
    });
  };

  const hmac: Shape["hmac"] = (domain, payload) => Effect.sync(() => macOf(key, domain, payload));

  const hmacMatches: Shape["hmacMatches"] = (domain, payload, digest) =>
    Effect.sync(
      () =>
        DIGEST.test(digest) &&
        NodeCrypto.timingSafeEqual(
          Buffer.from(digest, "hex"),
          Buffer.from(macOf(key, domain, payload), "hex"),
        ),
    );

  return KeyRing.of({
    seal,
    open,
    hmac,
    hmacMatches,
    fingerprint: fingerprintOf(key),
    masterKey: Redacted.make(key.master.toString("hex")),
  });
});

export const layer = (options: KeyRingOptions) => Layer.effect(KeyRing, make(options));
