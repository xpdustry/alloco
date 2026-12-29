// oxlint-disable-next-line effecttsgo/node-builtin-import -- Argon2id, CSPRNG bytes and constant-time comparison come from Node's OpenSSL; Effect has no equivalent.
import * as NodeCrypto from "node:crypto";

import * as Lease from "@alloco/core/locks/Lease.ts";
import * as LockOrder from "@alloco/core/locks/LockOrder.ts";
import * as TxScope from "@alloco/core/locks/TxScope.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import { KeyRing } from "#store/KeyRing.ts";

/** What a secret is for: one kind's digest never verifies as another's. */
type Kind = "session" | "token" | "invite" | "bootstrap";

/**
 * Put before an API token's secret, so a leaked one reads as alloco's. Tokens minted before have no
 * prefix and stay as they were, since the digest covers the whole secret. A scanner matches both:
 * `\b(?:alloco_)?tok_[0-9a-z]{6,26}\.[A-Za-z0-9_-]{43}`.
 */
export const TOKEN_PREFIX = "alloco_";

/** The unverified row ID in an `<id>.<random>` secret. */
export const idOf = (secret: Redacted.Redacted<string>): string =>
  Redacted.value(secret).split(".")[0] ?? "";

/** The unverified token ID of a bearer secret, minted with the prefix or without. */
export const tokenIdOf = (secret: Redacted.Redacted<string>): string => {
  const id = idOf(secret);
  return id.startsWith(TOKEN_PREFIX) ? id.slice(TOKEN_PREFIX.length) : id;
};

/** Argon2id cost. */
export interface PasswordHash {
  readonly memoryKiB: number;
  readonly passes: number;
  readonly parallelism: number;
}

export interface Options {
  readonly passwordHash?: PasswordHash | undefined;
}

/** What RFC 9106 recommends where memory is short. */
const RFC_9106_64_MIB: PasswordHash = { memoryKiB: 64 * 1024, passes: 3, parallelism: 4 };
const HASH_BYTES = 32;

/** The PHC string libargon2 writes, bounded so a damaged row cannot ask for the node's memory. */
const STORED =
  /^\$argon2id\$v=19\$m=([1-9]\d{0,5}),t=([1-9]\d?),p=([1-9]\d?)\$([A-Za-z0-9+/]{22})\$([A-Za-z0-9+/]{43})$/u;

const unpadded = (bytes: Buffer) => bytes.toString("base64").replace(/=+$/u, "");

// Uninterruptible: Node cannot cancel a running derivation, so the permit stays held until it ends.
const argon2id = (password: Redacted.Redacted<string>, nonce: Buffer, cost: PasswordHash) =>
  Effect.uninterruptible(
    Effect.callback<Buffer>((resume) => {
      NodeCrypto.argon2(
        "argon2id",
        {
          message: Redacted.value(password),
          nonce,
          memory: cost.memoryKiB,
          passes: cost.passes,
          parallelism: cost.parallelism,
          tagLength: HASH_BYTES,
        },
        (error, key) => resume(error === null ? Effect.succeed(key) : Effect.die(error)),
      );
    }),
  );

export class Credentials extends Context.Service<Credentials>()("alloco/access/Credentials", {
  make: Effect.fnUntraced(function* ({ passwordHash: cost = RFC_9106_64_MIB }: Options = {}) {
    const keyRing = yield* KeyRing;
    // One derivation at a time bounds memory, and leaves libuv's 4 threads to the filesystem.
    const deriving = Lease.mutexUnsafe(LockOrder.Locks.passwordHash);

    /** A secret shown once, and the keyed digest to store: a copy of the database signs in nobody. */
    const mint = Effect.fn("Credentials.mint")(function* (kind: Kind, id: string) {
      const random = NodeCrypto.randomBytes(32).toString("base64url");
      const secret = `${kind === "token" ? TOKEN_PREFIX : ""}${id}.${random}`;
      return {
        secret: Redacted.make(secret),
        hash: yield* keyRing.hmac(`access/${kind}`, secret),
      };
    });

    const matches = (kind: Kind, secret: Redacted.Redacted<string>, hash: string) =>
      keyRing.hmacMatches(`access/${kind}`, secret, hash);

    const hashPassword = Effect.fn("Credentials.hashPassword")(function* (
      password: Redacted.Redacted<string>,
    ) {
      yield* TxScope.assertOutsideWriteTx("Credentials.hashPassword");
      const salt = NodeCrypto.randomBytes(16);
      const hash = yield* deriving.use(() => argon2id(password, salt, cost));
      const parameters = `m=${cost.memoryKiB},t=${cost.passes},p=${cost.parallelism}`;
      return `$argon2id$v=19$${parameters}$${unpadded(salt)}$${unpadded(hash)}`;
    });

    /** Verifies at the cost `stored` names, so raising the default keeps old passwords good. */
    const verifyPassword = Effect.fn("Credentials.verifyPassword")(function* (
      password: Redacted.Redacted<string>,
      stored: string,
    ) {
      yield* TxScope.assertOutsideWriteTx("Credentials.verifyPassword");
      const [, memory, passes, parallelism, salt = "", hash = ""] = STORED.exec(stored) ?? [];
      if (hash === "") return false;
      const named = {
        memoryKiB: Number(memory),
        passes: Number(passes),
        parallelism: Number(parallelism),
      };
      // Argon2 refuses less than 8 KiB for each lane.
      if (named.memoryKiB < 8 * named.parallelism) return false;
      const expected = Buffer.from(hash, "base64");
      const actual = yield* deriving.use(() =>
        argon2id(password, Buffer.from(salt, "base64"), named),
      );
      return NodeCrypto.timingSafeEqual(expected, actual);
    });

    return { mint, matches, hashPassword, verifyPassword };
  }),
}) {}

export const layer = (options?: Options) => Layer.effect(Credentials, Credentials.make(options));
