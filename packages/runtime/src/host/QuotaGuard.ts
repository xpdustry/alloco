/**
 * Gates hard kernel project quotas on `NodeProbe`'s verdict: the volumes filesystem has project
 * quotas and the seccomp guard passed.
 *
 * A failed seccomp guard forces soft limits even on a quota-capable filesystem; a probe that did not
 * answer keeps the last verdict. Before the first verdict, the state is `pending` (treated as
 * disallowed); volume preparation waits on `firstVerdict` so it does not permanently record `soft`
 * prematurely.
 */
import * as Lease from "@alloco/core/locks/Lease.ts";
import * as LockOrder from "@alloco/core/locks/LockOrder.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

type Verdict = "pending" | "allowed" | "denied";

interface Shape {
  /** True only after a probe passes and until a probe fails. */
  readonly hardQuotasAllowed: Effect.Effect<boolean>;
  /** The latest verdict without probing; `None` while no probe has answered. */
  readonly verdict: Effect.Effect<Option.Option<boolean>>;
  /** Returns the latest verdict, running the registered probe first if none has run; `None` if unavailable. */
  readonly firstVerdict: Effect.Effect<Option.Option<boolean>>;
  readonly settle: (allowed: boolean) => Effect.Effect<void>;
  /** Registers `NodeProbe`'s probe effect for `firstVerdict` to trigger on demand. */
  readonly probeWith: (probe: Effect.Effect<void>) => Effect.Effect<void>;
}

export class QuotaGuard extends Context.Service<QuotaGuard, Shape>()("alloco/host/QuotaGuard") {}

const make = Effect.gen(function* () {
  const verdict = yield* Ref.make<Verdict>("pending");
  const probe = yield* Ref.make(Option.none<Effect.Effect<void>>());
  const probing = yield* Lease.mutex(LockOrder.Locks.quotaProbe);
  const answered = Effect.map(Ref.get(verdict), (found) =>
    found === "pending" ? Option.none() : Option.some(found === "allowed"),
  );
  const probeOnce = probing.use(
    Effect.gen(function* () {
      const registered = yield* Ref.get(probe);
      const found = yield* answered;
      if (Option.isSome(found) || Option.isNone(registered)) return;
      yield* registered.value;
    }),
  );
  return QuotaGuard.of({
    hardQuotasAllowed: Effect.map(Ref.get(verdict), (found) => found === "allowed"),
    verdict: answered,
    firstVerdict: Effect.gen(function* () {
      const found = yield* answered;
      if (Option.isSome(found)) return found;
      yield* probeOnce;
      return yield* answered;
    }),
    settle: (allowed) => Ref.set(verdict, allowed ? "allowed" : "denied"),
    probeWith: (run) => Ref.set(probe, Option.some(run)),
  });
});

export const layer = Layer.effect(QuotaGuard, make);

/** Pre-settled guard for tests that run without `NodeProbe`. */
export const settled = (allowed: boolean) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const guard = yield* QuotaGuard;
      yield* guard.settle(allowed);
    }),
  );
