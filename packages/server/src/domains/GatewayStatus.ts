import * as Loops from "@alloco/core/fibers/Loops.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as MutableRef from "effect/MutableRef";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Str from "effect/String";

import { Caddy } from "./Caddy.ts";
import * as GatewayConfig from "./CaddyConfig.ts";
import type { CaddySync } from "./CaddySync.ts";
import { CaddyError, type CaddyFailure } from "./DomainErrors.ts";
import * as Pass from "./GatewayPass.ts";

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
  /** Consecutive failed passes, refusals included; drives exponential backoff (`RETRY_BASE * 2^(failures - 1)`). */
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

  const pass = yield* Ref.make<Pass.Observation>({ _tag: "stale" });
  const begin = Ref.update(pass, (before) => Pass.next(before, { _tag: "Begin", at: 0 }));
  const stale = Effect.map(Ref.get(pass), (current) => current._tag === "stale");
  const runPass = <A>(body: Effect.Effect<A>) =>
    begin.pipe(Effect.andThen(body), Loops.repeat({ while: () => stale }));
  const configOf = (current: Pass.Observation) =>
    current._tag === "observed" ? Option.some(current.config) : Option.none<string | null>();
  const lastRead = Effect.map(Ref.get(pass), configOf);
  const takeRead = Ref.getAndUpdate(pass, (before) =>
    Pass.next(before, { _tag: "Consumed", at: 0 }),
  ).pipe(Effect.map(configOf));
  const replaced = () =>
    CaddyError.make({ operation: "read", detail: "the gateway restarted during the pass" });

  const trackLoad = Effect.fnUntraced(function* (load: Effect.Effect<void, CaddyFailure>) {
    if (yield* stale) return Result.fail(replaced());
    const result = yield* Effect.result(load);
    const refused = Result.isFailure(result) && result.failure._tag === "CaddyRejected";
    const after = yield* Ref.updateAndGet(pass, (before) =>
      Pass.next(before, { _tag: "Load", refused, at: 0 }),
    );
    return after._tag === "stale" ? Result.fail(replaced()) : result;
  });

  const recordSeen = (config: string | null, hash: string | null | undefined) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
      Effect.sync(() => {
        const after = Pass.next(Ref.getUnsafe(pass), { _tag: "Read", config, at: now });
        if (after._tag === "stale") return false;
        MutableRef.set(pass.ref, after);
        if (hash === undefined) return true;
        MutableRef.update(state.ref, (current) => ({
          ...current,
          appliedHash: hash,
          appliedRevision: hash === null ? null : (Ref.getUnsafe(rendered).get(hash) ?? null),
          checkedAt: now,
        }));
        return true;
      }),
    );

  const invalidate = () => {
    MutableRef.update(pass.ref, (before) => Pass.next(before, { _tag: "Restart", at: 0 }));
    MutableRef.update(state.ref, (current) => ({
      ...current,
      appliedHash: null,
      appliedRevision: null,
      checkedAt: null,
      unreachableSince: null,
      answeringSince: null,
      failures: 0,
    }));
  };

  const forget: Shape["forget"] = Effect.sync(invalidate);
  const claimRestart: Shape["claimRestart"] = (since) =>
    Effect.sync(() => {
      if (Ref.getUnsafe(state).unreachableSince !== since) return false;
      invalidate();
      return true;
    });

  const recordSynced = (pushed: boolean) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
      Ref.update(state, (current) =>
        Ref.getUnsafe(pass)._tag === "stale"
          ? current
          : {
              ...current,
              lastAppliedAt: pushed || current.lastAppliedAt === null ? now : current.lastAppliedAt,
              lastError: null,
              failures: 0,
              ...answered(current, now),
            },
      ),
    );

  const recordError = (
    error: { readonly _tag: string; readonly message: string },
    secretValues: ReadonlyArray<string>,
    transient: boolean,
  ) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
      Ref.update(state, (current) =>
        Ref.getUnsafe(pass)._tag === "stale"
          ? current
          : {
              ...current,
              lastError: { tag: error._tag, detail: scrub(error.message, secretValues), at: now },
              failures: transient ? current.failures + 1 : 0,
              ...(unanswered(error)
                ? { unreachableSince: current.unreachableSince ?? now, answeringSince: null }
                : answeredBy(error)
                  ? answered(current, now)
                  : {}),
            },
      ),
    );

  const observe: Effect.Effect<string | null, CaddyFailure> = Effect.gen(function* () {
    if (yield* stale) return yield* replaced();
    const sealed = yield* caddy.running;
    const config = Option.getOrNull(Option.map(sealed, Redacted.value));
    const running = config === null ? null : GatewayConfig.hashOf(config);
    if (!(yield* recordSeen(config, running))) return yield* replaced();
    if (running === undefined) {
      return yield* CaddyError.make({ operation: "read", detail: "Caddy's config is not JSON" });
    }
    return running;
  });

  return {
    runPass,
    takeRead,
    stale,
    trackLoad,
    lastRead,
    state,
    observe,
    rendered,
    recordError,
    recordSynced,
    claimRestart,
    forget,
  };
});

export type GatewayStatusStore = Effect.Success<typeof makeGatewayStatus>;
