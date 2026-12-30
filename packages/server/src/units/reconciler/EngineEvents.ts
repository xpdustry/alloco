/** Follows the engine's container events and wakes the server each one names. */
import { Ids } from "@alloco/contract";
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import { Logger } from "@alloco/core/observability/Logger.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { EngineOffline } from "@alloco/runtime/engine/EngineErrors.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FiberHandle from "effect/FiberHandle";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";

const EVENTS_OPEN_TIMEOUT = Duration.seconds(5);
const HEALTH_STATUS = "health_status: ";
/** Container events that may change what runs. */
const WAKES: ReadonlySet<string> = new Set([
  "create",
  "start",
  "die",
  "pause",
  "unpause",
  "destroy",
]);

const isUnitId = Schema.is(Ids.UnitId);

interface Options {
  readonly wake: (unitId: Ids.UnitId) => Effect.Effect<void>;
  readonly wakeAll: Effect.Effect<void>;
  /** Runs in the same step that lets a new stream open. */
  readonly onEnded: () => void;
}

export const make = Effect.fn("EngineEvents.make")(function* ({ wake, wakeAll, onEnded }: Options) {
  const engine = yield* Engine;
  const logger = yield* Logger;
  const ended = yield* PubSub.unbounded<void>();
  const events = yield* FiberHandle.make();
  let watching = false;
  /** Wakes the unit of each engine event until the stream ends. containerd replays none. */
  const follow = (opened: Deferred.Deferred<void>) =>
    engine.events({ type: ["container"], labels: { [Label.kind]: "server" } }).pipe(
      Effect.timeoutOrElse({
        duration: EVENTS_OPEN_TIMEOUT,
        orElse: () => Effect.fail(EngineOffline.make({ operation: "events", cause: "no answer" })),
      }),
      Effect.tap(() => Effect.andThen(Deferred.succeed(opened, undefined), wakeAll)),
      Effect.flatMap(
        Loops.each(
          Effect.fnUntraced(function* (event) {
            const named = event.attributes[Label.unit] ?? null;
            if (event.action === "oom") yield* logger.emit("unit.oom", { unitId: named }, "warn");
            const wakes = WAKES.has(event.action) || event.action.startsWith(HEALTH_STATUS);
            if (wakes && isUnitId(named)) yield* wake(named);
          }),
        ),
      ),
      Effect.scoped,
      Effect.match({ onSuccess: () => "closed", onFailure: (error) => error._tag }),
      Effect.flatMap((reason) =>
        Effect.sync(() => {
          watching = false;
          onEnded();
        }).pipe(
          Effect.andThen(logger.emit("unit.events.ended", { reason }, "warn")),
          Effect.andThen(PubSub.publish(ended, undefined)),
        ),
      ),
    );

  /** Follows the engine's events, unless it does. Returns once the stream opened or failed to. */
  const watch = Effect.gen(function* () {
    if (watching) return;
    watching = true;
    const opened = yield* Deferred.make<void>();
    const fiber = yield* Background.runOnly(events)(follow(opened));
    yield* Effect.raceFirst(Deferred.await(opened), Effect.asVoid(Fiber.await(fiber)));
  });

  return {
    watch,
    /** Tells each time the stream of engine events ends. */
    ended: PubSub.subscribe(ended),
  };
});
