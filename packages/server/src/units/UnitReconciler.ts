import type { Ids } from "@alloco/contract";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { makeReconcilerContext, makeReconcilerRuntime } from "./reconciler/ReconcilerContext.ts";
import { makeReconcilerPasses } from "./reconciler/ReconcilerPasses.ts";
import { makeReconcilerPower } from "./reconciler/ReconcilerPower.ts";
import type * as UnitProbes from "./UnitProbes.ts";

export type StartOutcome =
  | { readonly _tag: "started"; readonly runId: Ids.RunId; readonly containerId: string }
  | { readonly _tag: "alreadyRunning" };

export interface Options {
  /** How a `tcp` or `http` readiness check asks the unit; the node's own sockets by default. */
  readonly probe?: UnitProbes.Probe | undefined;
}

const make = Effect.fn("UnitReconciler.make")(function* (options: Options = {}) {
  const ctx = yield* makeReconcilerContext((unitId): Effect.Effect<void> => runtime.wake(unitId));
  const passes = yield* makeReconcilerPasses(ctx, options);
  const runtime = yield* makeReconcilerRuntime(ctx, passes);
  const power = yield* makeReconcilerPower(ctx, passes, runtime);

  const retired = (unitId: Ids.UnitId) =>
    FiberMap.remove(runtime.loops, unitId).pipe(
      Effect.andThen(ctx.forget(unitId)),
      // A unit that started after this one waits for it no longer.
      Effect.andThen(ctx.wakeWaiting),
    );

  return {
    boot: runtime.boot,
    engineBack: runtime.engineBack,
    ...power,
    ensureNetwork: passes.starter.ensureNetwork,
    retired,
    view: (unitId: Ids.UnitId) =>
      Effect.map(SubscriptionRef.get(ctx.views), (current) =>
        Option.fromNullishOr(current.get(unitId)),
      ),
    views: SubscriptionRef.get(ctx.views),
    changes: SubscriptionRef.changes(ctx.views),
    reconcileAll: runtime.reconcileAll,
    reconcile: (unitId: Ids.UnitId) =>
      Effect.andThen(passes.runPass(unitId), runtime.ensureLoop(unitId)),
    wake: runtime.wake,
    sweep: runtime.sweep,
    dispatch: ctx.queue.grant,
    startsPending: runtime.startsPending,
    strays: runtime.strays,
    activity: PubSub.subscribe(ctx.activity),
  };
});

export class UnitReconciler extends Context.Service<
  UnitReconciler,
  Effect.Success<ReturnType<typeof make>>
>()("alloco/units/UnitReconciler") {}

export const layer = (options?: Options) => Layer.effect(UnitReconciler, make(options));
