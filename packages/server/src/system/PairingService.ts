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
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import { PairingInvalid, PairingsFull } from "./SystemErrors.ts";

interface Shape {
  /** Opens a pairing for whoever asks: it grants nothing until a person approves its code. */
  readonly start: (
    name: string,
    address: string,
  ) => Effect.Effect<Wire.PairingStarted, PairingsFull>;
  readonly preview: (code: string) => Effect.Effect<Wire.PairingPreview, PairingInvalid>;
  /**
   * Runs `mint` for the pairing showing `code` and keeps its secret for the poll key. A refused
   * mint leaves the pairing waiting; a second approval is refused even while the first runs.
   */
  readonly approve: <E, R>(
    code: string,
    mint: Effect.Effect<Access.AgentTokenCreated, E, R>,
  ) => Effect.Effect<Access.AgentToken, E | PairingInvalid, R>;
  readonly deny: (code: string) => Effect.Effect<void, PairingInvalid>;
  /** What was decided. Anything but `pending` is answered once and forgets the pairing. */
  readonly claim: (
    pollKey: Redacted.Redacted<string>,
  ) => Effect.Effect<Wire.PairingOutcome, PairingInvalid>;
}

export class Pairings extends Context.Service<Pairings, Shape>()("alloco/system/Pairings") {}

export const PAIRING_TTL_MS = 10 * 60 * 1000;
/** An approval near the deadline still leaves the CLI this long to collect. */
const CLAIM_GRACE_MS = 60 * 1000;
export const MAX_PER_ADDRESS = 10;
export const MAX_PAIRINGS = 100;

/** No vowels, so no words, and nothing that reads as a digit. */
const CODE_LETTERS = "BCDFGHJKLMNPQRSTVWXZ";
const CODE_LENGTH = 8;
const POLL_KEY_BYTES = 32;

type State =
  | { readonly _tag: "pending" }
  | { readonly _tag: "minting" }
  | { readonly _tag: "denied" }
  | { readonly _tag: "approved"; readonly created: Redacted.Redacted<Access.AgentTokenCreated> };

interface Pairing {
  readonly code: string;
  readonly name: string;
  readonly address: string;
  readonly requestedAt: number;
  expiresAt: number;
  state: State;
}

const lettersOf = (code: string) => code.toUpperCase().replaceAll(/[^A-Z]/gu, "");

const shown = (code: string) => `${code.slice(0, 4)}-${code.slice(4)}`;

const make = () => {
  /** Keyed by the poll key's digest, so the key itself is never kept. */
  const pairings = new Map<string, Pairing>();

  const live = Effect.map(Clock.currentTimeMillis, (now) => {
    for (const [key, pairing] of pairings) {
      // Approval reserves this entry until the transaction settles. A concurrent poll
      // must not drop the only place that can deliver the minted credential.
      if (pairing.state._tag !== "minting" && pairing.expiresAt <= now) pairings.delete(key);
    }
    return now;
  });

  const waiting = Effect.fn("Pairings.waiting")(function* (code: string) {
    yield* live;
    const letters = lettersOf(code);
    for (const pairing of pairings.values()) {
      if (pairing.code === letters && pairing.state._tag === "pending") return pairing;
    }
    return yield* PairingInvalid.make({});
  });

  const unusedCode = () => {
    const used = new Set(Array.from(pairings.values(), (pairing) => pairing.code));
    let code = Crypto.randomText(CODE_LETTERS, CODE_LENGTH);
    while (used.has(code)) code = Crypto.randomText(CODE_LETTERS, CODE_LENGTH);
    return code;
  };

  const start: Shape["start"] = Effect.fn("Pairings.start")(function* (name, address) {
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
      expiresAt: now + PAIRING_TTL_MS,
      state: { _tag: "pending" },
    };
    pairings.set(Crypto.sha256Hex(pollKey), pairing);
    return {
      code: shown(pairing.code),
      pollKey,
      expiresAt: DateTime.makeUnsafe(pairing.expiresAt),
    };
  });

  const preview: Shape["preview"] = (code) =>
    Effect.map(waiting(code), (pairing) => ({
      name: pairing.name,
      address: pairing.address === "unknown" ? null : pairing.address,
      requestedAt: DateTime.makeUnsafe(pairing.requestedAt),
      expiresAt: DateTime.makeUnsafe(pairing.expiresAt),
    }));

  // Uninterruptible: a browser that leaves mid-mint must not strand a token whose secret is lost.
  const approve: Shape["approve"] = (code, mint) =>
    Effect.uninterruptible(
      Effect.gen(function* () {
        const pairing = yield* waiting(code);
        pairing.state = { _tag: "minting" };
        const created = yield* mint.pipe(
          Effect.onExit((exit) =>
            Effect.sync(() => {
              if (Exit.isFailure(exit)) pairing.state = { _tag: "pending" };
            }),
          ),
        );
        const now = yield* Clock.currentTimeMillis;
        pairing.expiresAt = Math.max(pairing.expiresAt, now + CLAIM_GRACE_MS);
        pairing.state = { _tag: "approved", created: Redacted.make(created) };
        return created.token;
      }),
    );

  const deny: Shape["deny"] = (code) =>
    Effect.map(waiting(code), (pairing) => {
      pairing.state = { _tag: "denied" };
    });

  const claim: Shape["claim"] = Effect.fn("Pairings.claim")(function* (pollKey) {
    yield* live;
    const key = Crypto.sha256Hex(Redacted.value(pollKey));
    const pairing = pairings.get(key);
    if (pairing === undefined) return yield* PairingInvalid.make({});
    const { state } = pairing;
    if (state._tag === "pending" || state._tag === "minting") return { status: "pending" };
    pairings.delete(key);
    return state._tag === "denied"
      ? { status: "denied" }
      : { status: "approved", created: Redacted.value(state.created) };
  });

  return Pairings.of({ start, preview, approve, deny, claim });
};

export const layer = Layer.sync(Pairings, make);
