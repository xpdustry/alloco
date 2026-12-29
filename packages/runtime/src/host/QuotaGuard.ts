/**
 * Whether volumes get hard project quotas. The node probe decides: the filesystem must have them,
 * and the seccomp guard that keeps containers from changing them must work. A probe that does not
 * answer keeps the last verdict. Volumes wait on `firstVerdict`, so none is recorded as soft early.
 */
import * as Lease from "@alloco/core/locks/Lease.ts";
import * as LockOrder from "@alloco/core/locks/LockOrder.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

const make = Effect.gen(function* () {
  let verdict = Option.none<boolean>();
  let probe: Effect.Effect<void> = Effect.void;
  const probing = yield* Lease.mutex(LockOrder.Locks.quotaProbe);
  const unlessKnown = (run: Effect.Effect<void>) =>
    Effect.suspend(() => (Option.isSome(verdict) ? Effect.void : run));
  return {
    hardQuotasAllowed: Effect.sync(() => Option.getOrElse(verdict, () => false)),
    /** `None` while no probe has answered. */
    verdict: Effect.sync(() => verdict),
    /** Runs the probe first if none has answered. */
    firstVerdict: Effect.andThen(
      unlessKnown(probing.use(() => unlessKnown(Effect.suspend(() => probe)))),
      Effect.sync(() => verdict),
    ),
    settle: (allowed: boolean) =>
      Effect.sync(() => {
        verdict = Option.some(allowed);
      }),
    /** The node probe registers itself here, since it depends on what waits for its verdict. */
    probeWith: (run: Effect.Effect<void>) =>
      Effect.sync(() => {
        probe = run;
      }),
  };
});

export class QuotaGuard extends Context.Service<QuotaGuard>()("alloco/host/QuotaGuard", { make }) {}

export const layer = Layer.effect(QuotaGuard, make);

/** For tests that run without the node probe. */
export const settled = (allowed: boolean) =>
  Layer.effectDiscard(Effect.flatMap(QuotaGuard, (guard) => guard.settle(allowed)));
