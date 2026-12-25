import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Str from "effect/String";

import { Caddy } from "./Caddy.ts";
import * as GatewayConfig from "./CaddyConfig.ts";
import type { CaddySync } from "./CaddySync.ts";
import { CaddyError } from "./DomainErrors.ts";

/**
 * The operator's `gateway-overlay.json`: `none` without one, `applied`, `refused` (unreadable,
 * failing its check, or rejected by Caddy on top of the bare config it runs) with why, or `pending`
 * while the gateway runs no bare config to put it on.
 */
export interface OverlayStatus {
  readonly state: "none" | "applied" | "refused" | "pending";
  readonly detail: string | null;
}

/** Gateway sync state: `synced`, `pending`, `rejected` (Caddy 4xx, previous config kept), or `unreachable`. */
type GatewayState = "synced" | "pending" | "rejected" | "unreachable";

export interface GatewayStatus {
  readonly desiredRevision: number | null;
  readonly desiredHash: string | null;
  readonly appliedRevision: number | null;
  readonly appliedHash: string | null;
  readonly checkedAt: number | null;
  readonly lastAppliedAt: number | null;
  /** Last pass error with credentials scrubbed. */
  readonly lastError: {
    readonly tag: string;
    readonly detail: string;
    readonly at: number;
  } | null;
  /** Consecutive transient failures; drives exponential backoff (`RETRY_BASE * 2^(failures - 1)`). */
  readonly failures: number;
  /** Since when a pass has gone unanswered: a read or a load timed out or found no socket. */
  readonly unreachableSince: number | null;
  /** Since when every pass has had Caddy's answer; `null` while unreachable or before the first. */
  readonly answeringSince: number | null;
  /** Fenced addresses/hostnames withheld from reuse until observed absent from Caddy's running config. */
  readonly fenced: { readonly addresses: number; readonly hostnames: number };
  readonly overlay: OverlayStatus;
}

export const stateOf = (status: GatewayStatus): GatewayState => {
  if (status.unreachableSince !== null) return "unreachable";
  if (
    status.checkedAt !== null &&
    status.desiredHash !== null &&
    status.appliedHash === status.desiredHash
  ) {
    return "synced";
  }
  return status.lastError?.tag === "CaddyRejected" ? "rejected" : "pending";
};

const REDACTED = "‹redacted›";

/** `lastError.tag` when the responding gateway belongs to a different installation. */
export const NOT_OURS = "GatewayNotOurs";

const unanswered = (error: { readonly _tag: string }) => error._tag === "CaddyOffline";

/** Failures that are Caddy's own answer, unlike a database or credential failure before asking it. */
const answeredBy = (error: { readonly _tag: string }) =>
  error._tag === "CaddyRejected" || error._tag === "CaddyError" || error._tag === NOT_OURS;

/** A pass Caddy answered to the end, so a read answered while its load hangs does not count. */
const answered = (current: GatewayStatus, now: number) => ({
  unreachableSince: null,
  answeringSince: current.unreachableSince === null ? (current.answeringSince ?? now) : now,
});

/** Scrubs secrets from Caddy error messages because Caddy may echo rejected config fragments. */
export const scrub = (detail: string, secrets: ReadonlyArray<string>) =>
  Arr.reduce(
    // Longest first: a secret holding another never leaves its tail behind.
    Arr.sort(secrets, Order.flip(Order.mapInput(Order.Number, (secret: string) => secret.length))),
    detail,
    (text, secret) => (secret === "" ? text : Str.replaceAll(secret, REDACTED)(text)),
  );

export const NO_OVERLAY: OverlayStatus = { state: "none", detail: null };

type Shape = CaddySync["Service"];

export const makeGatewayStatus = Effect.gen(function* () {
  const caddy = yield* Caddy;

  const state = yield* Ref.make<GatewayStatus>({
    desiredRevision: null,
    desiredHash: null,
    appliedRevision: null,
    appliedHash: null,
    checkedAt: null,
    lastAppliedAt: null,
    lastError: null,
    failures: 0,
    unreachableSince: null,
    answeringSince: null,
    fenced: { addresses: 0, hostnames: 0 },
    overlay: NO_OVERLAY,
  });

  const rendered = yield* Ref.make<ReadonlyMap<string, number>>(new Map());

  const lastRead = yield* Ref.make<Option.Option<string | null>>(Option.none());

  /** Bumped by `forget`: a read begun under an older gateway says nothing of this one. */
  const gateways = yield* Ref.make(0);

  const recordSeen = Effect.fn("CaddySync.recordSeen")(function* (
    running: string | null,
    gateway: number,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const revisions = yield* Ref.get(rendered);
    if ((yield* Ref.get(gateways)) !== gateway) return;
    yield* Ref.update(state, (current) => ({
      ...current,
      appliedHash: running,
      appliedRevision: running === null ? null : (revisions.get(running) ?? null),
      checkedAt: now,
    }));
  });

  const forget: Shape["forget"] = Ref.update(gateways, (gateway) => gateway + 1).pipe(
    Effect.andThen(
      Ref.update(state, (current) => ({
        ...current,
        appliedHash: null,
        appliedRevision: null,
        checkedAt: null,
      })),
    ),
  );

  const recordSynced = (pushed: boolean) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
      Ref.update(state, (current) => ({
        ...current,
        lastAppliedAt: pushed || current.lastAppliedAt === null ? now : current.lastAppliedAt,
        lastError: null,
        failures: 0,
        ...answered(current, now),
      })),
    );

  const recordError = (
    error: { readonly _tag: string; readonly message: string },
    secretValues: ReadonlyArray<string>,
    transient: boolean,
  ) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
      Ref.update(state, (current) => ({
        ...current,
        lastError: { tag: error._tag, detail: scrub(error.message, secretValues), at: now },
        failures: transient ? current.failures + 1 : 0,
        ...(unanswered(error)
          ? { unreachableSince: current.unreachableSince ?? now, answeringSince: null }
          : answeredBy(error)
            ? answered(current, now)
            : {}),
      })),
    );

  /**
   * Caddy answered this pass and still holds the refusal of an earlier one, which a pass that went
   * unanswered in between may have written over.
   */
  const recordRefusalStands = (detail: string, at: number) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
      Ref.update(state, (current) => ({
        ...current,
        lastError: { tag: "CaddyRejected", detail, at },
        failures: 0,
        ...answered(current, now),
      })),
    );

  const observe = Effect.flatMap(Ref.get(gateways), (gateway) =>
    caddy.running.pipe(
      Effect.tap((running) =>
        Ref.set(lastRead, Option.some(running.pipe(Option.map(Redacted.value), Option.getOrNull))),
      ),
      Effect.flatMap((running) => {
        if (Option.isNone(running)) return Effect.succeed(null);
        const hash = running.value.pipe(Redacted.value, GatewayConfig.hashOf);
        return hash === undefined
          ? CaddyError.make({ operation: "read", detail: "Caddy's config is not JSON" })
          : Effect.succeed(hash);
      }),
      Effect.tap((running) => recordSeen(running, gateway)),
    ),
  );

  return {
    lastRead,
    state,
    observe,
    rendered,
    recordError,
    recordSynced,
    recordRefusalStands,
    forget,
  };
});

export type GatewayStatusStore = Effect.Success<typeof makeGatewayStatus>;
