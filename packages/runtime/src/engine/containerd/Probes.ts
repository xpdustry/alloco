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

export const tick = (pending: boolean, task: "running" | "paused" | "ended") => {
  if (task !== "running") return task;
  return pending ? "inspect" : "launch";
};

export const inspect = (exit: number | null) => (exit === null ? "kill" : "launch");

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
  readonly livenessOf: (
    id: string,
    pid: number,
  ) => Effect.Effect<"running" | "paused" | "ended", EngineFailure>;
  readonly changed: (id: string, health: Healthcheck.Health) => Effect.Effect<void>;
}) {
  const { livenessOf, changed } = dependencies;
  const states = new Map<string, { readonly pid: number; health: Healthcheck.State }>();
  const watchers = yield* FiberMap.make<string>();

  const watching = Effect.fnUntraced(function* (subject: Subject) {
    const { id, pid, plan } = subject;
    const begun = yield* Clock.currentTimeMillis;
    const watcher = { pid, health: Healthcheck.STARTING };
    states.set(id, watcher);
    const inStartPeriod = Effect.map(
      Clock.currentTimeMillis,
      (now) => now - begun < Duration.toMillis(plan.startPeriod),
    );
    let pending: Probe | undefined;
    const probe = Effect.fn("Probes.probe")(function* (previous: Probe | undefined) {
      pending = undefined;
      if (previous !== undefined) {
        const exit = yield* previous.exited;
        if (inspect(exit) === "kill") {
          pending = previous;
          return yield* Effect.as(Effect.ignore(previous.kill), false);
        }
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
      const state = watcher.health;
      const isEarly = (yield* inStartPeriod) && state._tag === "starting";
      yield* Effect.sleep(isEarly ? plan.startInterval : plan.interval);
      const task = yield* livenessOf(id, pid);
      const next = tick(pending !== undefined, task);
      if (next === "paused" || next === "ended") return next === "paused";
      const wasEarly = yield* inStartPeriod;
      const passed = yield* probe(next === "inspect" ? pending : undefined).pipe(
        Effect.catchIf(
          (error) => error._tag !== "EngineOffline",
          () => Effect.succeed(false),
        ),
      );
      if (!passed && (yield* livenessOf(id, pid)) === "ended") return false;
      const health = Healthcheck.after(state, { passed, inStartPeriod: wasEarly }, plan);
      if (states.get(id) !== watcher) return false;
      watcher.health = health;
      if (state._tag !== health._tag) yield* changed(id, health._tag);
      return true;
    }).pipe(Effect.orElseSucceed(() => true));
    yield* Loops.repeat({ while: (isAlive) => isAlive === true })(pass).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (states.get(id) === watcher) states.delete(id);
        }),
      ),
    );
  });

  const watch = (subject: Subject, options?: { readonly onlyIfMissing: boolean }) =>
    Effect.suspend(() => {
      const samePid = states.get(subject.id)?.pid === subject.pid;
      const keepExisting = options?.onlyIfMissing === true && samePid;
      return Background.run(watchers, subject.id, { onlyIfMissing: keepExisting })(
        watching(subject),
      );
    });

  const forget = (id: string) =>
    Effect.suspend(() => {
      states.delete(id);
      return FiberMap.remove(watchers, id);
    });

  const healthOf = (id: string): Healthcheck.Health => states.get(id)?.health._tag ?? "starting";

  return { watch, forget, healthOf };
});
