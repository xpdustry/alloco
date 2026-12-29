import type * as NodeCrypto from "node:crypto";
import * as NodeModule from "node:module";

import { FileMode } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Str from "effect/String";

import * as KeyFile from "#store/KeyFile.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as Credentials from "./Credentials.ts";
import { CHEAP_PASSWORD_HASH, PASSWORD } from "./TestAccess.ts";

/** RFC 9106's memory-constrained recommendation, as a PHC string with 16- and 32-byte fields. */
const RFC_9106_HASH = /^\$argon2id\$v=19\$m=65536,t=3,p=4\$[A-Za-z0-9+/]{22}\$[A-Za-z0-9+/]{43}$/u;

const withCredentials =
  (options?: Credentials.Options) =>
  <A, E>(effect: Effect.Effect<A, E, Credentials.Credentials>) =>
    Effect.flatMap(TestStore.dataDir, (directory) =>
      effect.pipe(
        TestStore.boot(
          Credentials.layer(options).pipe(Layer.provideMerge(TestStore.layer(directory))),
        ),
      ),
    );

const nodeCrypto: typeof NodeCrypto = NodeModule.createRequire(import.meta.url)("node:crypto");

/**
 * Wraps the real `crypto.argon2` (live ESM bindings follow `syncBuiltinESMExports`): signals when
 * each derivation enters native code, and holds the first one's result until `releaseFirst`.
 */
const heldArgon2 = Effect.acquireRelease(
  Effect.sync(() => {
    const real = nodeCrypto.argon2;
    const firstEntered = Deferred.makeUnsafe<void>();
    /** Whether the first derivation had finished when the second entered native code. */
    const secondEntered = Deferred.makeUnsafe<boolean>();
    let calls = 0;
    let released = false;
    let firstFinished = false;
    let deliverFirst: (() => void) | undefined;
    const finishFirst = () => {
      if (!released || deliverFirst === undefined) return;
      firstFinished = true;
      deliverFirst();
    };
    const wrapped: typeof real = (algorithm, parameters, callback) => {
      calls += 1;
      if (calls > 1) {
        Deferred.doneUnsafe(secondEntered, Exit.succeed(firstFinished));
        real(algorithm, parameters, callback);
        return;
      }
      Deferred.doneUnsafe(firstEntered, Exit.void);
      real(algorithm, parameters, (error, key) => {
        deliverFirst = () => callback(error, key);
        finishFirst();
      });
    };
    nodeCrypto.argon2 = wrapped;
    NodeModule.syncBuiltinESMExports();
    return {
      firstEntered,
      secondEntered,
      releaseFirst: () => {
        released = true;
        finishFirst();
      },
      restore: () => {
        nodeCrypto.argon2 = real;
        NodeModule.syncBuiltinESMExports();
      },
    };
  }),
  (native) => Effect.sync(native.restore),
);

/**
 * What v2026.12.6 itself left on a throwaway node (the W1d upgrade drill on a VM since deleted): its
 * `master.key`, a token it minted, and the digest it stored. Made by that release, not by this code.
 */
const V2026_12_6 = {
  key: "48314fa20e6c5005e771ca2ac872413d1f9616a2a185ff88fca0f914da943cbc\n",
  secret: "tok_01m9y68yxjeyxr3wsweffym8kd.IITUjYQu134nNraWggegbXsEbntgR_3SWBtN-GoWWdc",
  digest: "b24de64101c03804fd345fd1d0edccbe867a74d98845d5aa4566ae04b986fb66",
};

layer(TestStore.platform, { buildPerTest: true })("access/Credentials", (it) => {
  it.effect("verifies a token v2026.12.6 minted, and refuses it with the prefix put in front", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* TestStore.dataDir;
      const key = KeyFile.keyOf(Buffer.from(V2026_12_6.key.trim(), "hex"));
      yield* TestStore.boot(TestStore.database(directory))(
        TestStore.write(
          WriteSql.use(
            (sql) =>
              sql`UPDATE installation SET key_fingerprint = ${KeyFile.fingerprintOf(key)} WHERE singleton = 1`,
          ),
        ),
      );
      yield* fs.writeFileString(TestStore.keyFile(directory), V2026_12_6.key, {
        mode: FileMode.of({ owner: { r: true, w: true } }),
      });
      const [kept, prefixed, ids] = yield* TestStore.boot(
        Credentials.layer().pipe(Layer.provideMerge(TestStore.layer(directory))),
      )(
        Effect.gen(function* () {
          const credentials = yield* Credentials.Credentials;
          const old = Redacted.make(V2026_12_6.secret);
          const withPrefix = Redacted.make(`${Credentials.TOKEN_PREFIX}${V2026_12_6.secret}`);
          return [
            yield* credentials.matches("token", old, V2026_12_6.digest),
            yield* credentials.matches("token", withPrefix, V2026_12_6.digest),
            [old, withPrefix].map(Credentials.tokenIdOf),
          ] as const;
        }),
      );
      assert.isTrue(kept);
      // Both find the same row, and the digest refuses the second like any wrong secret.
      assert.isFalse(prefixed);
      assert.deepStrictEqual(ids, [
        "tok_01m9y68yxjeyxr3wsweffym8kd",
        "tok_01m9y68yxjeyxr3wsweffym8kd",
      ]);
    }),
  );

  it.effect("mints a token as alloco_tok_<id>.<43>, which a scanner and the reader both know", () =>
    withCredentials()(
      Effect.gen(function* () {
        const credentials = yield* Credentials.Credentials;
        const minted = yield* credentials.mint("token", "tok_k7m4t9");
        const secret = Redacted.value(minted.secret);
        const session = yield* credentials.mint("session", "ses_k7m4t9");
        // The pattern beside TOKEN_PREFIX, for secret scanners: both shapes, nothing around them.
        const scanner = /\b(?:alloco_)?tok_[0-9a-z]{6,26}\.[A-Za-z0-9_-]{43}/gu;
        assert.match(secret, /^alloco_tok_k7m4t9\.[A-Za-z0-9_-]{43}$/u);
        assert.deepStrictEqual(`Bearer ${secret}, then ${V2026_12_6.secret}.`.match(scanner), [
          secret,
          V2026_12_6.secret,
        ]);
        assert.strictEqual(Credentials.tokenIdOf(minted.secret), "tok_k7m4t9");
        const verified = yield* credentials.matches("token", minted.secret, minted.hash);
        assert.isTrue(verified);
        // Sessions keep their form.
        assert.match(Redacted.value(session.secret), /^ses_k7m4t9\./u);
      }),
    ),
  );

  it.effect("hashes with RFC 9106's 64 MiB Argon2id by default and verifies it", () =>
    withCredentials()(
      Effect.gen(function* () {
        const credentials = yield* Credentials.Credentials;
        const stored = yield* credentials.hashPassword(PASSWORD);
        const right = yield* credentials.verifyPassword(PASSWORD, stored);

        assert.match(stored, RFC_9106_HASH);
        assert.isTrue(right);
      }),
    ),
  );

  it.effect("verifies with the cost a hash names, and refuses anything but Argon2id", () =>
    withCredentials({ passwordHash: CHEAP_PASSWORD_HASH })(
      Effect.gen(function* () {
        const credentials = yield* Credentials.Credentials;
        const cheap = yield* credentials.hashPassword(PASSWORD);
        const again = yield* credentials.hashPassword(PASSWORD);
        const validSalt = "AAAAAAAAAAAAAAAAAAAAAA";
        const validTag = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
        const refused = yield* Effect.forEach(
          [
            "",
            "scrypt$1024$8$1$c2FsdA$aGFzaA",
            Str.replace("v=19", "v=16")(cheap),
            `$argon2id$v=19$m=0,t=1,p=1$${validSalt}$${validTag}`,
            `$argon2id$v=19$m=99999999,t=1,p=1$${validSalt}$${validTag}`,
            `$argon2id$v=19$m=1024,t=0,p=1$${validSalt}$${validTag}`,
            `$argon2id$v=19$m=1024,t=99,p=1$${validSalt}$${validTag}`,
            `$argon2id$v=19$m=1024,t=1,p=0$${validSalt}$${validTag}`,
            `$argon2id$v=19$m=1024,t=1,p=32$${validSalt}$${validTag}`,
            `$argon2id$v=19$m=8,t=1,p=4$${validSalt}$${validTag}`,
            `$argon2id$v=19$m=1024,t=1,p=1$short$${validTag}`,
            `$argon2id$v=19$m=1024,t=1,p=1$${validSalt}$short`,
          ],
          (stored) => credentials.verifyPassword(PASSWORD, stored),
          { concurrency: 1 },
        );
        const verified = yield* credentials.verifyPassword(PASSWORD, cheap);
        const wrong = yield* credentials.verifyPassword(Redacted.make("wrong horse"), cheap);

        assert.match(cheap, /^\$argon2id\$v=19\$m=8,t=1,p=1\$/u);
        assert.notStrictEqual(cheap, again, "every hash has its own salt");
        assert.isTrue(verified);
        assert.isFalse(wrong);
        assert.isTrue(Arr.every(refused, (ok) => ok === false));
      }),
    ),
  );

  it.effect("holds its permit while an interrupted derivation is still in native code", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const native = yield* heldArgon2;
        yield* withCredentials({ passwordHash: CHEAP_PASSWORD_HASH })(
          Effect.gen(function* () {
            const credentials = yield* Credentials.Credentials;
            const first = yield* Effect.forkChild(credentials.hashPassword(PASSWORD));
            yield* Deferred.await(native.firstEntered);
            const interrupting = yield* Fiber.interrupt(first).pipe(Effect.forkChild);
            const second = yield* Effect.forkChild(credentials.hashPassword(PASSWORD));
            // Scheduler turns only: an interruptible derivation frees the permit within a few.
            yield* Effect.replicateEffect(Effect.yieldNow, 64);
            const interruptWaited = interrupting.pollUnsafe() === undefined;
            const secondWaited = !Deferred.isDoneUnsafe(native.secondEntered);

            native.releaseFirst();
            const firstExit = yield* Fiber.await(first);
            yield* Fiber.join(interrupting);
            const firstFinishedBeforeSecond = yield* Deferred.await(native.secondEntered);
            const hash = yield* Fiber.join(second);

            assert.isTrue(interruptWaited, "interrupting waits for the native derivation");
            assert.isTrue(secondWaited, "no second derivation starts while the first runs");
            assert.isTrue(firstFinishedBeforeSecond);
            assert.isTrue(Exit.hasInterrupts(firstExit));
            assert.match(hash, /^\$argon2id\$v=19\$m=8,t=1,p=1\$/u);
          }),
        );
      }),
    ),
  );
});
