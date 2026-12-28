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
    const passing = {
      output: Stream.empty,
      exitCode: Effect.succeed(0),
      exited: Effect.succeed(0),
      kill: Effect.void,
    };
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
      exited: Effect.succeed(null),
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
      exited: Effect.succeed(0),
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

it.effect("reports only the current task's health and clears it when the task ends", () =>
  Effect.gen(function* () {
    let ended = false;
    const probes = yield* Probes.make({
      livenessOf: () => Effect.succeed(ended ? "ended" : "running"),
      changed: () => Effect.void,
    });
    const run = Effect.succeed({
      output: Stream.empty,
      exitCode: Effect.succeed(0),
      exited: Effect.succeed(0),
      kill: Effect.void,
    });
    yield* probes.watch({ id: "c", pid: 1, plan: PLAN, run });
    yield* TestClock.adjust("10 seconds");
    assert.strictEqual(probes.healthOf("c"), "healthy");
    const replacement = { id: "c", pid: 2, plan: PLAN, run };
    const first = yield* probes.watch(replacement, { onlyIfMissing: true });
    assert.strictEqual(probes.healthOf("c"), "starting");
    yield* probes.watch(replacement, { onlyIfMissing: true });
    assert.isUndefined(first.pollUnsafe());
    yield* TestClock.adjust("10 seconds");
    assert.strictEqual(probes.healthOf("c"), "healthy");
    ended = true;
    yield* TestClock.adjust("10 seconds");
    assert.strictEqual(probes.healthOf("c"), "starting");
  }),
);

it.effect("does not launch a second check until the timed-out one exits", () =>
  Effect.gen(function* () {
    const { probes } = yield* probing;
    const exit = yield* Deferred.make<number>();
    let runs = 0;
    const run = Effect.sync(() => {
      runs += 1;
      return {
        output: Stream.empty,
        exitCode: Deferred.await(exit),
        exited: Effect.map(Deferred.isDone(exit), (done) => (done ? 0 : null)),
        kill: Effect.fail(offline),
      };
    });
    yield* probes.watch({ id: "c", pid: 1, plan: PLAN, run });
    yield* TestClock.adjust("41 seconds");
    assert.strictEqual(runs, 1);
    assert.strictEqual(probes.healthOf("c"), "unhealthy");
    yield* Deferred.succeed(exit, 0);
    yield* TestClock.adjust("21 seconds");
    assert.isAbove(runs, 1);
    assert.strictEqual(probes.healthOf("c"), "healthy");
  }),
);

it.effect("a retiring watcher cannot clear its replacement's claim to the same pid", () =>
  Effect.gen(function* () {
    const { probes, changes } = yield* probing;
    const run = Effect.succeed({
      output: Stream.empty,
      exitCode: Effect.succeed(0),
      exited: Effect.succeed(0),
      kill: Effect.void,
    });
    const subject = { id: "c", pid: 1, plan: PLAN, run };
    yield* probes.watch(subject);
    yield* TestClock.adjust("1 second");
    yield* probes.watch(subject);
    yield* TestClock.adjust("6 seconds");
    yield* probes.watch(subject, { onlyIfMissing: true });
    yield* TestClock.adjust("4 seconds");
    assert.deepStrictEqual(changes, ["healthy"]);
  }),
);
