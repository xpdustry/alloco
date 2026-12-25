// oxlint-disable-next-line effecttsgo/node-builtin-import -- Argon2id, CSPRNG bytes and constant-time comparison come from Node's OpenSSL; Effect has no equivalent.
import * as NodeCrypto from "node:crypto";

import * as Lease from "@alloco/core/locks/Lease.ts";
import * as LockOrder from "@alloco/core/locks/LockOrder.ts";
import * as TxScope from "@alloco/core/locks/TxScope.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Str from "effect/String";

import { KeyRing } from "#store/KeyRing.ts";

/** Secret domain separator; HMAC digests for one kind never verify as another. */
type Kind = "session" | "token" | "invite" | "bootstrap";

/**
 * Put before an API token's secret, so it reads as alloco's wherever it leaks:
 * `alloco_tok_k7m4t9.<43 base64url characters>`. Tokens minted before have no prefix and verify
 * as they were minted, since the digest covers the whole secret. A secret scanner can match both:
 * `\b(?:alloco_)?tok_[0-9a-z]{6,26}\.[A-Za-z0-9_-]{43}` (no lookaround: most have none).
 */
export const TOKEN_PREFIX = "alloco_";

interface Minted {
  /** `<id>.<random>`, `alloco_<id>.<random>` for a token; shown once and never stored. */
  readonly secret: Redacted.Redacted<string>;
  /** Keyed HMAC digest stored in SQLite so a database dump alone cannot authenticate. */
  readonly hash: string;
}

interface Shape {
  readonly mint: (kind: Kind, id: string) => Effect.Effect<Minted>;
  readonly matches: (
    kind: Kind,
    secret: Redacted.Redacted<string>,
    hash: string,
  ) => Effect.Effect<boolean>;
  /** Hashes a password into an Argon2id PHC string (`$argon2id$v=19$m=<KiB>,t=<passes>,p=<lanes>$<salt>$<hash>`). */
  readonly hashPassword: (password: Redacted.Redacted<string>) => Effect.Effect<string>;
  /** Verifies a password using the cost parameters embedded in the stored PHC string so raising defaults keeps old hashes valid. */
  readonly verifyPassword: (
    password: Redacted.Redacted<string>,
    stored: string,
  ) => Effect.Effect<boolean>;
}

export class Credentials extends Context.Service<Credentials, Shape>()(
  "alloco/access/Credentials",
) {}

/** Extracts the unverified row ID prefix from a `<id>.<random>` secret. */
export const idOf = (secret: Redacted.Redacted<string>): string =>
  Str.split(Redacted.value(secret), ".")[0];

/**
 * The unverified token ID of a bearer secret, with or without `TOKEN_PREFIX`. Which form a token
 * was minted in is for its digest to say: a prefix added or dropped fails it like any wrong secret.
 */
export const tokenIdOf = (secret: Redacted.Redacted<string>): string => {
  const id = idOf(secret);
  return Str.startsWith(TOKEN_PREFIX)(id) ? id.slice(TOKEN_PREFIX.length) : id;
};

/** RFC 9106 Argon2id cost parameters. */
export interface PasswordHash {
  readonly memoryKiB: number;
  readonly passes: number;
  readonly parallelism: number;
}

export interface Options {
  /** Defaults to RFC 9106's memory-constrained recommendation: 64 MiB, 3 passes, 4 lanes. */
  readonly passwordHash?: PasswordHash | undefined;
}

const RFC_9106_64_MIB: PasswordHash = { memoryKiB: 64 * 1024, passes: 3, parallelism: 4 };
const ARGON2_VERSION = 19;
const SALT_BYTES = 16;
const HASH_BYTES = 32;
const SECRET_BYTES = 32;
const MIN_MEMORY_KIB = 8;
const MAX_MEMORY_KIB = 256 * 1024;
const MIN_PASSES = 1;
const MAX_PASSES = 32;
const MIN_PARALLELISM = 1;
const MAX_PARALLELISM = 16;
const MIN_SALT_BYTES = 8;
const MAX_SALT_BYTES = 64;
const MIN_HASH_BYTES = 16;
const MAX_HASH_BYTES = 64;
/** The PHC string format libargon2 writes: salt and hash in unpadded base64. */
const ARGON2_STORED =
  /^\$argon2id\$v=19\$m=(?<memory>\d+),t=(?<passes>\d+),p=(?<parallelism>\d+)\$(?<salt>[A-Za-z0-9+/]+)\$(?<hash>[A-Za-z0-9+/]+)$/u;

type Groups = Readonly<Record<string, string | undefined>>;

const inRange = (value: number, min: number, max: number) =>
  Number.isSafeInteger(value) && value >= min && value <= max;

const validCost = (cost: PasswordHash) =>
  inRange(cost.memoryKiB, MIN_MEMORY_KIB, MAX_MEMORY_KIB) &&
  inRange(cost.passes, MIN_PASSES, MAX_PASSES) &&
  inRange(cost.parallelism, MIN_PARALLELISM, MAX_PARALLELISM) &&
  cost.memoryKiB >= 8 * cost.parallelism;

const unpadded = (bytes: Buffer) => Str.replace(/=+$/u, "")(bytes.toString("base64"));

const decodeUnpadded = (raw: string | undefined, minBytes: number, maxBytes: number) => {
  if (raw === undefined || raw.length === 0) return undefined;
  const decoded = Buffer.from(raw, "base64");
  if (!inRange(decoded.length, minBytes, maxBytes)) return undefined;
  return unpadded(decoded) === raw ? decoded : undefined;
};

const parseStored = (groups: Groups) => {
  const cost: PasswordHash = {
    memoryKiB: Number(groups["memory"]),
    passes: Number(groups["passes"]),
    parallelism: Number(groups["parallelism"]),
  };
  if (!validCost(cost)) return undefined;
  const salt = decodeUnpadded(groups["salt"], MIN_SALT_BYTES, MAX_SALT_BYTES);
  const expected = decodeUnpadded(groups["hash"], MIN_HASH_BYTES, MAX_HASH_BYTES);
  if (salt === undefined || expected === undefined) return undefined;
  return { cost, salt, expected };
};

/**
 * Runs OpenSSL Argon2id uninterruptibly once started because Node cannot cancel an in-flight
 * libuv job, keeping the semaphore permit held until the native callback finishes.
 */
const argon2id = (
  password: Redacted.Redacted<string>,
  salt: Buffer,
  cost: PasswordHash,
  tagLength: number,
) =>
  Effect.uninterruptible(
    Effect.callback<Buffer>((resume) => {
      NodeCrypto.argon2(
        "argon2id",
        {
          message: Redacted.value(password),
          nonce: salt,
          memory: cost.memoryKiB,
          passes: cost.passes,
          parallelism: cost.parallelism,
          tagLength,
        },
        (error, key) => resume(error === null ? Effect.succeed(key) : Effect.die(error)),
      );
    }),
  );

const sameBytes = (expected: Buffer) => (actual: Buffer) =>
  expected.length === actual.length && NodeCrypto.timingSafeEqual(expected, actual);

const make = Effect.fn("Credentials.make")(function* (options: Options = {}) {
  const keyRing = yield* KeyRing;
  const cost = options.passwordHash ?? RFC_9106_64_MIB;
  if (!validCost(cost)) {
    return yield* Effect.die("invalid Argon2id passwordHash parameters");
  }
  // Serialize Argon2id derivations to bound peak memory and avoid starving libuv's 4-thread pool
  // for filesystem I/O. Permit acquisition stays interruptible; only the native derivation is uninterruptible.
  const deriving = Lease.mutexUnsafe(LockOrder.Locks.passwordHash);
  const domain = (kind: Kind) => `access/${kind}`;

  const mint: Shape["mint"] = Effect.fn("Credentials.mint")(function* (kind, id) {
    const prefix = kind === "token" ? TOKEN_PREFIX : "";
    const secret = `${prefix}${id}.${NodeCrypto.randomBytes(SECRET_BYTES).toString("base64url")}`;
    return { secret: Redacted.make(secret), hash: yield* keyRing.hmac(domain(kind), secret) };
  });

  const matches: Shape["matches"] = (kind, secret, hash) =>
    keyRing.hmacMatches(domain(kind), secret, hash);

  const hashPassword: Shape["hashPassword"] = Effect.fn("Credentials.hashPassword")(
    function* (password) {
      yield* TxScope.assertOutsideWriteTx("Credentials.hashPassword");
      const salt = NodeCrypto.randomBytes(SALT_BYTES);
      const hash = yield* deriving.use(() => argon2id(password, salt, cost, HASH_BYTES));
      const parameters = `m=${cost.memoryKiB},t=${cost.passes},p=${cost.parallelism}`;
      return `$argon2id$v=${ARGON2_VERSION}$${parameters}$${unpadded(salt)}$${unpadded(hash)}`;
    },
  );

  const verifyPassword: Shape["verifyPassword"] = Effect.fn("Credentials.verifyPassword")(
    function* (password, stored) {
      yield* TxScope.assertOutsideWriteTx("Credentials.verifyPassword");
      const groups = ARGON2_STORED.exec(stored)?.groups;
      const parsed = groups === undefined ? undefined : parseStored(groups);
      return parsed === undefined
        ? false
        : yield* deriving.use(() =>
            argon2id(password, parsed.salt, parsed.cost, parsed.expected.length).pipe(
              Effect.map(sameBytes(parsed.expected)),
            ),
          );
    },
  );

  return Credentials.of({ mint, matches, hashPassword, verifyPassword });
});

export const layer = (options?: Options) => Layer.effect(Credentials, make(options));
