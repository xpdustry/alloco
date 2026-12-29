/**
 * Pairings wait in memory only: a restart drops them, and the CLI asks for a new code. Each has a
 * short code a person types into the panel, and a private poll key that alone collects the token.
 */
import { type Access, Pairings as Wire } from "@alloco/contract";
import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import { PairingInvalid, PairingsFull } from "./SystemErrors.ts";

export const PAIRING_TTL_MS = 10 * 60 * 1000;
export const MAX_PER_ADDRESS = 10;
export const MAX_PAIRINGS = 100;

/** No vowels, so no words, and nothing that reads as a digit. */
const CODE_LETTERS = "BCDFGHJKLMNPQRSTVWXZ";
const CODE_LENGTH = 8;
const POLL_KEY_BYTES = 32;

interface Pairing {
  readonly code: string;
  readonly name: string;
  readonly address: string;
  readonly requestedAt: number;
  /** `minting` while an approval creates the token: it holds the code and does not expire. */
  state: "pending" | "minting" | "approved" | "denied";
  expiresAt: number;
  created?: Redacted.Redacted<Access.AgentTokenCreated>;
}

const lettersOf = (code: string) => code.toUpperCase().replaceAll(/[^A-Z]/gu, "");

const shown = (code: string) => `${code.slice(0, 4)}-${code.slice(4)}`;

const make = Effect.sync(() => {
  /** Keyed by the poll key's digest, so the key itself is never kept. */
  const pairings = new Map<string, Pairing>();

  const live = Effect.map(Clock.currentTimeMillis, (now) => {
    for (const [key, pairing] of pairings) {
      if (pairing.state !== "minting" && pairing.expiresAt <= now) pairings.delete(key);
    }
    return now;
  });

  const waiting = Effect.fn("Pairings.waiting")(function* (code: string) {
    yield* live;
    const letters = lettersOf(code);
    for (const pairing of pairings.values()) {
      if (pairing.code === letters && pairing.state === "pending") return pairing;
    }
    return yield* PairingInvalid.make({});
  });

  const unusedCode = () => {
    const used = new Set(Array.from(pairings.values(), (pairing) => pairing.code));
    let code = Crypto.randomText(CODE_LETTERS, CODE_LENGTH);
    while (used.has(code)) code = Crypto.randomText(CODE_LETTERS, CODE_LENGTH);
    return code;
  };

  /** Opens a pairing for whoever asks: it grants nothing until a person approves its code. */
  const start = Effect.fn("Pairings.start")(function* (name: string, address: string) {
    const now = yield* live;
    const theirs = Array.from(pairings.values()).filter((each) => each.address === address);
    const blocking =
      theirs.length >= MAX_PER_ADDRESS
        ? theirs
        : pairings.size >= MAX_PAIRINGS
          ? Array.from(pairings.values())
          : [];
    if (blocking.length > 0) {
      const freeAt = Math.min(...blocking.map((each) => each.expiresAt));
      return yield* PairingsFull.make({
        retryAfterSeconds: Math.max(1, Math.ceil((freeAt - now) / 1000)),
      });
    }
    const pollKey = Crypto.randomBase64Url(POLL_KEY_BYTES);
    const pairing: Pairing = {
      code: unusedCode(),
      name,
      address,
      requestedAt: now,
      state: "pending",
      expiresAt: now + PAIRING_TTL_MS,
    };
    pairings.set(Crypto.sha256Hex(pollKey), pairing);
    return {
      code: shown(pairing.code),
      pollKey,
      expiresAt: DateTime.makeUnsafe(pairing.expiresAt),
    };
  });

  const preview = (code: string) =>
    Effect.map(waiting(code), (pairing): Wire.PairingPreview => ({
      name: pairing.name,
      address: pairing.address === "unknown" ? null : pairing.address,
      requestedAt: DateTime.makeUnsafe(pairing.requestedAt),
      expiresAt: DateTime.makeUnsafe(pairing.expiresAt),
    }));

  /**
   * Runs `mint` for the pairing showing `code` and keeps its secret for the poll key. A refused
   * mint leaves the pairing waiting. Uninterruptible: a browser that leaves meanwhile must not
   * strand a token whose secret is lost.
   */
  const approve = <E, R>(code: string, mint: Effect.Effect<Access.AgentTokenCreated, E, R>) =>
    Effect.uninterruptible(
      Effect.gen(function* () {
        const pairing = yield* waiting(code);
        pairing.state = "minting";
        const created = yield* Effect.onError(mint, () =>
          Effect.sync(() => {
            pairing.state = "pending";
          }),
        );
        const now = yield* Clock.currentTimeMillis;
        pairing.created = Redacted.make(created);
        pairing.expiresAt = Math.max(pairing.expiresAt, now + 60_000);
        pairing.state = "approved";
        return created.token;
      }),
    );

  const deny = (code: string) =>
    Effect.map(waiting(code), (pairing) => {
      pairing.state = "denied";
    });

  /** What was decided. Anything but `pending` is answered once and forgets the pairing. */
  const claim = Effect.fn("Pairings.claim")(function* (pollKey: Redacted.Redacted<string>) {
    yield* live;
    const key = Crypto.sha256Hex(Redacted.value(pollKey));
    const pairing = pairings.get(key);
    if (pairing === undefined) return yield* PairingInvalid.make({});
    const { created, state } = pairing;
    let outcome: Wire.PairingOutcome = { status: "pending" };
    if (state === "pending" || state === "minting") return outcome;
    pairings.delete(key);
    outcome =
      created === undefined
        ? { status: "denied" }
        : { status: "approved", created: Redacted.value(created) };
    return outcome;
  });

  return { start, preview, approve, deny, claim };
});

export class Pairings extends Context.Service<Pairings>()("alloco/system/Pairings", { make }) {}

export const layer = Layer.effect(Pairings, make);
