import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";

import { EngineError, type EngineFailure, EngineOffline } from "../EngineErrors.ts";
import * as Healthcheck from "./Healthcheck.ts";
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
const passing = Effect.succeed(true);

const probing = Effect.fnUntraced(function* (
  liveness: Effect.Effect<"running" | "ended"> = Effect.succeed("running"),
) {
  const changes: Array<string> = [];
  const { watch, healthOf } = yield* Probes.make({
    livenessOf: () => liveness,
    changed: (_, health) => Effect.sync(() => changes.push(health)),
  });
  return {
    changes,
    health: () => healthOf("c"),
    watch: (
      pid: number,
      run: Effect.Effect<boolean, EngineFailure>,
      options?: Parameters<typeof watch>[1],
    ) => watch({ id: "c", pid, plan: PLAN, run }, options),
  };
});

it("reads Docker's forms of a check, and its defaults", () => {
  assert.isNull(Healthcheck.planOf(null));
  assert.isNull(Healthcheck.planOf({ Test: ["NONE"], Retries: 1 }));
  const plan = Healthcheck.planOf({ Test: ["CMD-SHELL", "true"], Interval: 0 });
  assert.deepInclude(plan, {
    command: ["/bin/sh", "-c", "true"],
    interval: Duration.seconds(30),
    retries: 3,
  });
});

it.effect("counts a check that cannot run, but not while containerd is away", () =>
  Effect.gen(function* () {
    const { watch, health, changes } = yield* probing();
    let runs = 0;
    yield* watch(
      1,
      Effect.suspend((): Effect.Effect<boolean, EngineFailure> => {
        runs += 1;
        if (runs === 1) return Effect.fail(offline);
        return runs <= 3 ? Effect.fail(refused) : passing;
      }),
    );
    yield* TestClock.adjust("20 seconds");
    assert.strictEqual(health(), "starting");
    yield* TestClock.adjust("10 seconds");
    assert.strictEqual(health(), "unhealthy");
    yield* TestClock.adjust("10 seconds");
    assert.deepStrictEqual(changes, ["unhealthy", "healthy"]);
  }),
);

it.effect("reports only the current task's health, and none once it ended", () =>
  Effect.gen(function* () {
    let isEnded = false;
    const { watch, health } = yield* probing(Effect.sync(() => (isEnded ? "ended" : "running")));
    yield* watch(1, passing);
    yield* TestClock.adjust("10 seconds");
    assert.strictEqual(health(), "healthy");
    const second = yield* watch(2, passing, { onlyIfMissing: true });
    assert.strictEqual(health(), "starting");
    yield* watch(2, passing, { onlyIfMissing: true });
    assert.isUndefined(second.pollUnsafe());
    yield* TestClock.adjust("10 seconds");
    assert.strictEqual(health(), "healthy");
    isEnded = true;
    yield* TestClock.adjust("10 seconds");
    assert.strictEqual(health(), "starting");
  }),
);

it.effect("keeps a new task's watcher when the one before it ends late", () =>
  Effect.gen(function* () {
    const late = yield* Deferred.make<"running" | "ended">();
    let checks = 0;
    const { watch, changes } = yield* probing(
      Effect.suspend(() => {
        checks += 1;
        return checks === 1 ? Deferred.await(late) : Effect.succeed("running" as const);
      }),
    );
    yield* watch(1, passing);
    yield* TestClock.adjust("10 seconds");
    yield* watch(2, passing, { onlyIfMissing: true });
    yield* Deferred.succeed(late, "ended");
    yield* TestClock.adjust("6 seconds");
    yield* watch(2, passing, { onlyIfMissing: true });
    yield* TestClock.adjust("4 seconds");
    assert.deepStrictEqual(changes, ["healthy"]);
  }),
);
