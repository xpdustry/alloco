import * as Background from "@alloco/core/fibers/Background.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";

import type { EngineFailure } from "../EngineErrors.ts";
import * as Healthcheck from "./Healthcheck.ts";

interface Subject {
  readonly id: string;
  readonly pid: number;
  readonly plan: Healthcheck.Plan;
  /** Runs the check once: whether it passed. */
  readonly run: Effect.Effect<boolean, EngineFailure>;
}

/** Checks the health of running containers, each run by one watcher. */
export const make = Effect.fnUntraced(function* (dependencies: {
  readonly livenessOf: (
    id: string,
    pid: number,
  ) => Effect.Effect<"running" | "paused" | "ended", EngineFailure>;
  readonly changed: (id: string, health: Healthcheck.State["_tag"]) => Effect.Effect<void>;
}) {
  const { livenessOf, changed } = dependencies;
  const states = new Map<string, { readonly pid: number; health: Healthcheck.State }>();
  const watchers = yield* FiberMap.make<string>();

  const watching = Effect.fnUntraced(function* ({ id, pid, plan, run }: Subject) {
    const watcher = { pid, health: Healthcheck.STARTING };
    states.set(id, watcher);
    const startsUntil = (yield* Clock.currentTimeMillis) + Duration.toMillis(plan.startPeriod);
    const isStarting = Effect.map(Clock.currentTimeMillis, (now) => now < startsUntil);

    /** Answers whether to go on. */
    const pass = Effect.gen(function* () {
      const isEarly = (yield* isStarting) && watcher.health._tag === "starting";
      yield* Effect.sleep(isEarly ? plan.startInterval : plan.interval);
      const task = yield* livenessOf(id, pid);
      if (task !== "running") return task === "paused";
      const inStartPeriod = yield* isStarting;
      // A check that cannot run counts as failed, unless containerd is away.
      const passed = yield* Effect.catchIf(
        run,
        (error) => error._tag !== "EngineOffline",
        () => Effect.succeed(false),
      );
      if (!passed && (yield* livenessOf(id, pid)) === "ended") return false;
      if (states.get(id) !== watcher) return false;
      const before = watcher.health._tag;
      watcher.health = Healthcheck.after(watcher.health, { passed, inStartPeriod }, plan);
      if (watcher.health._tag !== before) yield* changed(id, watcher.health._tag);
      return true;
    }).pipe(Effect.orElseSucceed(() => true));

    yield* Loops.repeat({ while: (goesOn) => goesOn === true })(pass).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (states.get(id) === watcher) states.delete(id);
        }),
      ),
    );
  });

  return {
    /** `onlyIfMissing` keeps a watcher of the same run. */
    watch: (subject: Subject, options?: { readonly onlyIfMissing: boolean }) =>
      Effect.suspend(() => {
        const isWatched = states.get(subject.id)?.pid === subject.pid;
        const onlyIfMissing = options?.onlyIfMissing === true && isWatched;
        return Background.run(watchers, subject.id, { onlyIfMissing })(watching(subject));
      }),
    forget: (id: string) =>
      Effect.suspend(() => {
        states.delete(id);
        return FiberMap.remove(watchers, id);
      }),
    healthOf: (id: string) => states.get(id)?.health._tag ?? "starting",
  };
});
