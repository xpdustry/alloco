import * as Attached from "@alloco/core/fibers/Attached.ts";
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Bounded from "@alloco/core/fibers/Bounded.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

import type { EngineError, EngineFailure } from "../EngineErrors.ts";
import type { OutputChunk } from "../EngineTypes.ts";
import * as Healthcheck from "./Healthcheck.ts";

interface Probe {
  readonly output: Stream.Stream<OutputChunk, EngineError>;
  readonly exitCode: Effect.Effect<number, EngineFailure>;
  readonly exited: Effect.Effect<number | null, EngineFailure>;
  readonly kill: Effect.Effect<void, EngineFailure>;
}

interface Subject {
  readonly id: string;
  readonly pid: number;
  readonly plan: Healthcheck.Plan;
  readonly run: Effect.Effect<Probe, EngineFailure, Scope.Scope>;
}

export const make = Effect.fnUntraced(function* (dependencies: {
  readonly livenessOf: (id: string) => Effect.Effect<"running" | "paused" | "ended", EngineFailure>;
  readonly changed: (id: string, health: Healthcheck.Health) => Effect.Effect<void>;
}) {
  const { livenessOf, changed } = dependencies;
  const states = new Map<string, Healthcheck.State>();
  const pids = new Map<string, number>();
  const watchers = yield* FiberMap.make<string>();

  const settle = Effect.fnUntraced(function* (id: string, state: Healthcheck.State) {
    const before = states.get(id);
    states.set(id, state);
    if (before?.health !== state.health) yield* changed(id, state.health);
  });

  const watching = Effect.fnUntraced(function* (subject: Subject) {
    const { id, pid, plan } = subject;
    const begun = yield* Clock.currentTimeMillis;
    states.set(id, Healthcheck.STARTING);
    const inStartPeriod = Effect.map(
      Clock.currentTimeMillis,
      (now) => now - begun < Duration.toMillis(plan.startPeriod),
    );
    let pending: Probe | undefined;
    const probe = Effect.fn("Probes.probe")(function* () {
      const previous = pending;
      pending = undefined;
      if (previous !== undefined && (yield* previous.exited) === null) {
        pending = previous;
        return yield* Effect.as(Effect.ignore(previous.kill), false);
      }
      const check = yield* subject.run;
      return yield* check.exitCode.pipe(
        Attached.alongside(Effect.ignore(Bounded.drain(check.output))),
        Effect.map((code) => code === 0),
        Effect.timeoutOrElse({
          duration: plan.timeout,
          orElse: () => {
            pending = check;
            return Effect.as(Effect.ignore(check.kill), false);
          },
        }),
      );
    }, Effect.scoped);
    const pass = Effect.gen(function* () {
      const state = states.get(id) ?? Healthcheck.STARTING;
      const isEarly = (yield* inStartPeriod) && state.health === "starting";
      yield* Effect.sleep(isEarly ? plan.startInterval : plan.interval);
      const liveness = yield* livenessOf(id);
      if (liveness !== "running") return liveness === "paused";
      const wasEarly = yield* inStartPeriod;
      const passed = yield* probe().pipe(
        Effect.catchIf(
          (error) => error._tag !== "EngineOffline",
          () => Effect.succeed(false),
        ),
      );
      if (!passed && (yield* livenessOf(id)) === "ended") return false;
      yield* settle(id, Healthcheck.after(state, { passed, inStartPeriod: wasEarly }, plan));
      return true;
    }).pipe(Effect.orElseSucceed(() => true));
    yield* Loops.repeat({ while: (isAlive) => isAlive === true })(pass).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (pids.get(id) === pid) pids.delete(id);
        }),
      ),
    );
  });

  const watch = (subject: Subject, options?: { readonly onlyIfMissing: boolean }) =>
    Effect.suspend(() => {
      const samePid = pids.get(subject.id) === subject.pid;
      const keepExisting = options?.onlyIfMissing === true && samePid;
      if (!keepExisting) pids.set(subject.id, subject.pid);
      return Background.run(watchers, subject.id, { onlyIfMissing: keepExisting })(
        watching(subject),
      );
    });

  const forget = (id: string) =>
    Effect.andThen(
      FiberMap.remove(watchers, id),
      Effect.sync(() => {
        states.delete(id);
        pids.delete(id);
      }),
    );

  const healthOf = (id: string): Healthcheck.Health => states.get(id)?.health ?? "starting";

  return { watch, forget, healthOf };
});
