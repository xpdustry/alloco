import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

import { EngineError, EngineOffline } from "../EngineErrors.ts";
import * as Probes from "./Probes.ts";

const PLAN = {
  command: ["check"],
  interval: Duration.seconds(10),
  timeout: Duration.seconds(5),
  startPeriod: Duration.zero,
  startInterval: Duration.seconds(1),
  retries: 2,
};
const refused = EngineError.make({ operation: "check health", detail: "exec failed" });
const offline = EngineOffline.make({ operation: "check health", cause: "restart" });

const probing = Effect.gen(function* () {
  const changes: Array<string> = [];
  const probes = yield* Probes.make({
    livenessOf: () => Effect.succeed("running"),
    changed: (_, health) => Effect.sync(() => changes.push(health)),
  });
  return { probes, changes };
});

it.effect("counts a probe that cannot run, and probes again", () =>
  Effect.gen(function* () {
    const { probes, changes } = yield* probing;
    let runs = 0;
    const passing = { output: Stream.empty, exitCode: Effect.succeed(0), kill: Effect.void };
    const run = Effect.gen(function* () {
      runs += 1;
      if (runs === 1) return yield* offline;
      return runs <= 3 ? yield* refused : passing;
    });
    yield* probes.watch({ id: "c", pid: 1, plan: PLAN, run });
    yield* TestClock.adjust("20 seconds");
    assert.strictEqual(probes.healthOf("c"), "starting");
    yield* TestClock.adjust("10 seconds");
    assert.strictEqual(probes.healthOf("c"), "unhealthy");
    yield* TestClock.adjust("10 seconds");
    assert.deepStrictEqual(changes, ["unhealthy", "healthy"]);
  }),
);

it.effect("reads what a probe prints while it waits", () =>
  Effect.gen(function* () {
    const { probes, changes } = yield* probing;
    const printed = yield* Deferred.make<number>();
    const run = Effect.succeed({
      output: Stream.fromEffectDrain(Deferred.succeed(printed, 0)),
      exitCode: Deferred.await(printed),
      kill: Effect.void,
    });
    yield* probes.watch({ id: "c", pid: 1, plan: PLAN, run });
    yield* TestClock.adjust("10 seconds");
    assert.deepStrictEqual(changes, ["healthy"]);
  }),
);

it.effect("replaces an ending watcher when adopting a new task pid", () =>
  Effect.gen(function* () {
    const oldCheck = yield* Deferred.make<"running" | "ended">();
    const changes: Array<string> = [];
    let checks = 0;
    const probes = yield* Probes.make({
      livenessOf: () => {
        checks += 1;
        return checks === 1 ? Deferred.await(oldCheck) : Effect.succeed("running");
      },
      changed: (_, health) => Effect.sync(() => changes.push(health)),
    });
    const passing = Effect.succeed({
      output: Stream.empty,
      exitCode: Effect.succeed(0),
      kill: Effect.void,
    });
    yield* probes.watch({ id: "c", pid: 101, plan: PLAN, run: passing });
    yield* TestClock.adjust("10 seconds");
    yield* probes.watch({ id: "c", pid: 202, plan: PLAN, run: passing }, { onlyIfMissing: true });
    yield* Deferred.succeed(oldCheck, "ended");
    yield* TestClock.adjust("10 seconds");
    assert.deepStrictEqual(changes, ["healthy"]);
  }),
);
