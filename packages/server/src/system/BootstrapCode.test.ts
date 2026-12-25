import { silent } from "@alloco/core/observability/Logger.ts";
import { assert, it, layer } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";

import { Authenticator, BOOTSTRAP_TTL_MS } from "#access/Authenticator.ts";
import * as TestAccess from "#access/TestAccess.ts";
import * as TestStore from "#store/TestStore.ts";

import * as BootstrapCode from "./BootstrapCode.ts";

/**
 * What the node's file holds now: `undefined` when there is none, or when the node removed it
 * between this reader's two looks.
 */
const codeIn = Effect.fn("codeIn")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const file = `${dir}/${BootstrapCode.FILE}`;
  const info = yield* Effect.option(fs.stat(file));
  const code = yield* Effect.option(fs.readFileString(file));
  if (info._tag === "None" || code._tag === "None") return undefined;
  assert.strictEqual(info.value.mode & 0o777, 0o600, "only the node's owner reads the code");
  assert.notStrictEqual(code.value, "", "a reader never finds the file half written");
  return code.value.trimEnd();
});

/**
 * The file once the pass a clock move woke has landed, and, while the node still waits for its
 * first sign-up, once its next pass is armed. The pass's writes are real I/O, which the test clock
 * does not wait on: a reader can see the renamed file while the pass that renamed it has yet to
 * arm the next, and a clock moved before then leaves that pass a whole period behind. Asks again
 * on the live clock until both hold, however long the machine takes: the row's own timeout is the
 * only bound.
 */
const settledCode = (
  dir: string,
  settled: (code: string | undefined) => boolean,
  next: "armed" | "none",
) =>
  TestClock.testClockWith((clock) =>
    TestClock.withLive(
      Effect.repeat(Effect.sleep("5 millis").pipe(Effect.andThen(codeIn(dir))), {
        until: (code) =>
          settled(code) && (next === "none" || clock.stateUnsafe().sleeps.length > 0),
      }),
    ),
  );

const spend = (code: string | Redacted.Redacted<string>) =>
  Effect.flatMap(Authenticator, (authenticator) =>
    authenticator.bootstrap({
      ...TestAccess.ADMIN,
      token: typeof code === "string" ? Redacted.make(code) : code,
    }),
  );

const refused = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(effect), (error) =>
    typeof error === "object" && error !== null && "_tag" in error ? error._tag : "?",
  );

const booted = (dir: string) =>
  Layer.build(BootstrapCode.layer({ dataDir: dir }).pipe(Layer.provide(silent)));

layer(TestStore.platform, { buildPerTest: true })("bootstrap code", (it) => {
  it.effect("is written private at boot, kept fresh while the node waits, and goes once used", () =>
    TestAccess.bare(() =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-bootstrap-" });
        // A file left world-readable before is made the owner's alone on the first write.
        yield* fs.writeFileString(`${dir}/${BootstrapCode.FILE}`, "stale\n", { mode: 0o644 });
        yield* booted(dir);
        const first = yield* settledCode(dir, (code) => code !== undefined, "armed");
        assert.isDefined(first);
        assert.notStrictEqual(first, "stale");

        yield* TestClock.adjust(BootstrapCode.REFRESH_EVERY);
        const second = yield* settledCode(
          dir,
          (code) => code !== undefined && code !== first,
          "armed",
        );
        assert.isDefined(second);
        assert.notStrictEqual(second, first, "a fresh code, half a lifetime on");
        const replaced = yield* refused(spend(first ?? ""));
        assert.strictEqual(replaced, "InvalidBootstrapToken");

        yield* spend(second ?? "");
        yield* TestClock.adjust(BootstrapCode.REFRESH_EVERY);
        const spent = yield* settledCode(dir, (code) => code === undefined, "none");
        assert.isUndefined(spent, "the code goes once someone exists");
        yield* TestClock.adjust(BootstrapCode.REFRESH_EVERY);
        const later = yield* codeIn(dir);
        assert.isUndefined(later, "and nothing mints another");

        // A boot after setup finds no code to write, and removes one left behind.
        yield* fs.writeFileString(`${dir}/${BootstrapCode.FILE}`, "left\n");
        yield* booted(dir);
        const left = yield* codeIn(dir);
        assert.isUndefined(left);
      }).pipe(Effect.scoped),
    ),
  );

  it.effect("refuses a code older than its lifetime, as it refuses a wrong one", () =>
    TestAccess.bare(() =>
      Effect.gen(function* () {
        const authenticator = yield* Authenticator;
        const old = yield* authenticator.createBootstrapToken;
        yield* TestClock.adjust(BOOTSTRAP_TTL_MS);
        const expired = yield* spend(old).pipe(refused);
        assert.strictEqual(expired, "InvalidBootstrapToken");
        const fresh = yield* authenticator.createBootstrapToken;
        yield* TestClock.adjust(BOOTSTRAP_TTL_MS - 1);
        yield* spend(fresh);
      }),
    ),
  );
});

it("refreshes well within a code's lifetime", () => {
  assert.isAtMost(2 * Duration.toMillis(BootstrapCode.REFRESH_EVERY), BOOTSTRAP_TTL_MS);
});
