import { type Access, Ids } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Redacted from "effect/Redacted";
import { TestClock } from "effect/testing";

import * as Layer from "./PairingService.ts";
import { MAX_PAIRINGS, MAX_PER_ADDRESS, PAIRING_TTL_MS, Pairings } from "./PairingService.ts";

const ADDRESS = "198.51.100.7";

const CREATED: Access.AgentTokenCreated = {
  token: {
    id: Ids.TokenId.make("tok_01m83gn9e8ef7bz15dxksj99sv"),
    name: "mcp",
    ownerId: Ids.PersonId.make("per_01m83gn9e8ef7bz15dxksj99sv"),
    grants: [],
    followsOwner: false,
    createdAt: DateTime.makeUnsafe(0),
    lastUsedAt: null,
    expiresAt: null,
    revokedAt: null,
  },
  secret: "alloco_tok_k7m4t9.secret",
};

const run = <A, E>(body: (pairings: Pairings["Service"]) => Effect.Effect<A, E>) =>
  Effect.flatMap(Pairings, body).pipe(Effect.provide(Layer.layer));

const key = (started: { readonly pollKey: string }) => Redacted.make(started.pollKey);

const decided = (
  pairings: Pairings["Service"],
  started: { readonly pollKey: string },
  status: "pending" | "denied" | "approved",
) =>
  Effect.map(pairings.claim(key(started)), (outcome) => assert.strictEqual(outcome.status, status));

describe("system/Pairings", () => {
  it.effect("hands the token to the poll key once, and the code decides once", () =>
    run((pairings) =>
      Effect.gen(function* () {
        const started = yield* pairings.start("mcp", ADDRESS);
        assert.match(started.code, /^[B-DF-HJ-NP-TV-XZ]{4}-[B-DF-HJ-NP-TV-XZ]{4}$/u);
        const pending = yield* pairings.claim(key(started));
        assert.deepStrictEqual(pending, { status: "pending" });

        const typed = ` ${started.code.toLowerCase().replace("-", " ")} `;
        assert.strictEqual((yield* pairings.preview(typed)).name, "mcp");
        const token = yield* pairings.approve(typed, Effect.succeed(CREATED));
        assert.notProperty(token, "secret");

        const again = yield* Effect.flip(pairings.approve(started.code, Effect.succeed(CREATED)));
        assert.strictEqual(again._tag, "PairingInvalid");
        assert.strictEqual(
          (yield* Effect.flip(pairings.deny(started.code)))._tag,
          "PairingInvalid",
        );

        // The code is shown on a screen: it must never collect the token.
        const byCode = yield* Effect.flip(pairings.claim(Redacted.make(started.code)));
        assert.strictEqual(byCode._tag, "PairingInvalid");
        const claimed = yield* pairings.claim(key(started));
        assert.deepStrictEqual(claimed, { status: "approved", created: CREATED });
        assert.strictEqual(
          (yield* Effect.flip(pairings.claim(key(started))))._tag,
          "PairingInvalid",
        );
      }),
    ),
  );

  it.effect("says a denial once, and mints nothing for it", () =>
    run((pairings) =>
      Effect.gen(function* () {
        const started = yield* pairings.start("mcp", ADDRESS);
        yield* pairings.deny(started.code);
        const late = yield* Effect.flip(
          pairings.approve(started.code, Effect.die("minted after a denial")),
        );
        assert.strictEqual(late._tag, "PairingInvalid");
        yield* decided(pairings, started, "denied");
        assert.strictEqual(
          (yield* Effect.flip(pairings.claim(key(started))))._tag,
          "PairingInvalid",
        );
      }),
    ),
  );

  it.effect("mints once even when the CLI polls across expiry during approval", () =>
    run((pairings) =>
      Effect.gen(function* () {
        const started = yield* pairings.start("mcp", ADDRESS);
        const gate = yield* Deferred.make<void>();
        const first = yield* pairings
          .approve(started.code, Effect.as(Deferred.await(gate), CREATED))
          .pipe(Effect.forkChild({ startImmediately: true }));
        const second = yield* Effect.flip(
          pairings.approve(started.code, Effect.die("minted twice")),
        );
        assert.strictEqual(second._tag, "PairingInvalid");
        yield* TestClock.adjust(PAIRING_TTL_MS);
        yield* decided(pairings, started, "pending");
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(first);
        yield* decided(pairings, started, "approved");
      }),
    ),
  );

  it.effect("keeps waiting after a refused mint", () =>
    run((pairings) =>
      Effect.gen(function* () {
        const started = yield* pairings.start("mcp", ADDRESS);
        const refused = yield* Effect.flip(pairings.approve(started.code, Effect.fail("ceiling")));
        assert.strictEqual(refused, "ceiling");
        yield* decided(pairings, started, "pending");
        yield* pairings.approve(started.code, Effect.succeed(CREATED));
      }),
    ),
  );

  it.effect("expires undecided, and leaves a late approval a minute to be collected", () =>
    run((pairings) =>
      Effect.gen(function* () {
        const forgotten = yield* pairings.start("mcp", ADDRESS);
        const late = yield* pairings.start("mcp", ADDRESS);
        yield* TestClock.adjust(PAIRING_TTL_MS - 1);
        yield* pairings.approve(late.code, Effect.succeed(CREATED));
        yield* TestClock.adjust(1);
        assert.strictEqual(
          (yield* Effect.flip(pairings.preview(forgotten.code)))._tag,
          "PairingInvalid",
        );
        assert.strictEqual(
          (yield* Effect.flip(pairings.claim(key(forgotten))))._tag,
          "PairingInvalid",
        );
        yield* decided(pairings, late, "approved");

        const never = yield* pairings.start("mcp", ADDRESS);
        yield* pairings.approve(never.code, Effect.succeed(CREATED));
        yield* TestClock.adjust(PAIRING_TTL_MS);
        assert.strictEqual((yield* Effect.flip(pairings.claim(key(never))))._tag, "PairingInvalid");
      }),
    ),
  );

  it.effect("bounds what waits per address and in all, until some expire", () =>
    run((pairings) =>
      Effect.gen(function* () {
        for (let at = 0; at < MAX_PER_ADDRESS; at++) yield* pairings.start("mcp", ADDRESS);
        yield* TestClock.adjust("1 minute");
        const full = yield* Effect.flip(pairings.start("mcp", ADDRESS));
        assert.strictEqual(full.retryAfterSeconds, PAIRING_TTL_MS / 1000 - 60);
        for (let at = MAX_PER_ADDRESS; at < MAX_PAIRINGS; at++) {
          yield* pairings.start("mcp", `203.0.113.${at}`);
        }
        assert.strictEqual(
          (yield* Effect.flip(pairings.start("mcp", "192.0.2.1")))._tag,
          "PairingsFull",
        );
        yield* TestClock.adjust(PAIRING_TTL_MS);
        yield* pairings.start("mcp", ADDRESS);
      }),
    ),
  );
});
