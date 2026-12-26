import { Ids } from "@alloco/contract";
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import { Logger } from "@alloco/core/observability/Logger.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { EngineOffline } from "@alloco/runtime/engine/EngineErrors.ts";
import type { EngineEvent } from "@alloco/runtime/engine/EngineTypes.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FiberHandle from "effect/FiberHandle";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import * as SubscriptionRef from "effect/SubscriptionRef";

import type { ReconcilerState } from "./ReconcilerState.ts";
import type { UnitLoops } from "./UnitLoops.ts";
import type { Activity } from "./UnitViews.ts";

const EVENTS_OPEN_TIMEOUT = Duration.seconds(5);

const isUnitId = Schema.is(Ids.UnitId);

const HEALTH_STATUS = "health_status: ";

/** Container events that may change what is running. Each wakes a pass. */
const WAKES: ReadonlySet<string> = new Set([
  "create",
  "start",
  "die",
  "pause",
  "unpause",
  "destroy",
]);

interface EngineWatchDependencies {
  readonly tell: ReconcilerState["tell"];
  readonly unseen: ReconcilerState["unseen"];
  readonly wake: UnitLoops["wake"];
  readonly views: ReconcilerState["views"];
  readonly queue: ReconcilerState["queue"];
}

export const makeEngineWatch = Effect.fnUntraced(function* ({
  tell,
  unseen,
  wake,
  views,
  queue,
}: EngineWatchDependencies) {
  const logger = yield* Logger;
  const engine = yield* Engine;

  const consumer = yield* FiberHandle.make();

  /** The event consumer's stream ended and its fiber is exiting; the next watch replaces it. */
  const consumerEnded = yield* Ref.make(false);

  /**
   * Wakes the pass of a container event's unit; the event is reported after it
   * runs. Each event starts its own trace: under the event stream's span, which lives as long as the
   * stream does, every event would join one trace until the tracing backend rejects it as too large.
   */
  const handle = Effect.fn("UnitReconciler.handle", { root: true })(function* (event: EngineEvent) {
    const told: Activity = {
      _tag: "observed",
      action: event.action,
      containerId: event.id,
      timeNano: event.timeNano,
    };
    const named = event.attributes[Label.unit];
    if (event.action === "oom") yield* logger.emit("unit.oom", { unitId: named ?? null }, "warn");
    const wakes = WAKES.has(event.action) || Str.startsWith(HEALTH_STATUS)(event.action);
    if (named === undefined || !isUnitId(named) || !wakes) return yield* tell(told);
    unseen.set(named, [...(unseen.get(named) ?? []), told]);
    yield* wake(named);
  });

  const ended = (reason: string) =>
    Ref.set(consumerEnded, true).pipe(
      Effect.andThen(logger.emit("unit.events.ended", { reason }, "warn")),
      Effect.andThen(tell({ _tag: "eventsEnded", reason })),
    );

  const consume = Effect.fn("UnitReconciler.consume")(
    function* (opened: Deferred.Deferred<void>) {
      const events = yield* engine
        .events({
          type: ["container"],
          labels: { [Label.kind]: "server" },
        })
        .pipe(
          Effect.timeoutOrElse({
            duration: EVENTS_OPEN_TIMEOUT,
            orElse: () =>
              Effect.fail(EngineOffline.make({ operation: "events", cause: "no answer" })),
          }),
        );
      yield* Deferred.succeed(opened, undefined);
      // containerd replays no events, so every unit is checked against its container.
      const current = yield* SubscriptionRef.get(views);
      yield* queue.gather(current.keys());
      yield* Effect.forEach(current.keys(), wake, { concurrency: 1, discard: true });
      yield* events.pipe(Loops.each(handle));
    },
    Effect.scoped,
    Effect.matchEffect({
      onSuccess: () => ended("closed"),
      onFailure: (error) => ended(error._tag),
    }),
  );

  /**
   * Starts watching engine events unless already watching; waits up to 5 s for the stream to open.
   */
  const watchEngine = Effect.gen(function* () {
    const dying = yield* Ref.getAndSet(consumerEnded, false);
    const opened = yield* Deferred.make<void>();
    // If a consumer is already running, `run` skips this one and returns a completed fiber.
    const fiber = yield* Background.runOnly(consumer, { onlyIfMissing: !dying })(consume(opened));
    yield* opened.pipe(
      Deferred.await,
      Effect.raceFirst(fiber.pipe(Fiber.await, Effect.asVoid)),
      Effect.timeoutOption(EVENTS_OPEN_TIMEOUT),
    );
  });

  return { watchEngine };
});

export type EngineWatch = Effect.Success<ReturnType<typeof makeEngineWatch>>;
