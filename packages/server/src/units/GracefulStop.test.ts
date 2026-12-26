import { Engine } from "@alloco/runtime/engine/Engine.ts";
import type { ContainerId } from "@alloco/runtime/engine/EngineTypes.ts";
import { FakeEngineControl } from "@alloco/runtime/engine/FakeEngine.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import { Projects } from "#catalog/ProjectService.ts";
import { Units } from "#catalog/UnitService.ts";
import * as TestStore from "#store/TestStore.ts";

import * as TestLifecycle from "./TestLifecycle.ts";
import { UnitReconciler } from "./UnitReconciler.ts";

/** A running game, its console attached; made from the graceful recipe unless `plain`. */
const runningGame = Effect.fn("runningGame")(function* (
  world: TestLifecycle.World,
  options: { readonly plain?: boolean } = {},
) {
  const project = yield* (yield* Projects).create(world.admin, world.org, { name: "games" });
  const unit = yield* (yield* Units).create(world.admin, project.id, {
    name: "lobby",
    kind: "game",
    limits: { cpuMillis: 1000, memoryMiB: 1024, pidsLimit: 256 },
  });
  const revision = options.plain === true ? null : yield* TestLifecycle.recipeRevision();
  yield* TestLifecycle.desire(unit.id, revision);
  yield* (yield* UnitReconciler).start(world.admin, unit.id);
  const container = yield* TestLifecycle.started(unit.id);
  yield* TestLifecycle.consoleAttached(unit.id);
  return { unit: unit.id, container };
});

/** How the container ended, and whether alloco had to signal it. */
const ending = Effect.fn("ending")(function* (container: ContainerId) {
  const engine = yield* Engine;
  const control = yield* FakeEngineControl;
  const inspected = yield* engine.inspectContainer(container);
  const calls = yield* control.calls;
  return {
    exitCode: inspected.state.running ? null : inspected.state.exitCode,
    signalled: Arr.contains(calls, "stop container"),
  };
});

layer(TestStore.platform, { buildPerTest: true })("units/GracefulStop", (it) => {
  it.effect("saves and stops a game over its console on a person's stop, before any signal", () =>
    TestLifecycle.world((world) =>
      Effect.gen(function* () {
        const game = yield* runningGame(world);
        yield* TestLifecycle.obeys(game.container, { saves: true, exits: true });
        yield* (yield* UnitReconciler).stop(world.admin, game.unit);
        const written = yield* TestLifecycle.stdinOf(game.container);
        assert.strictEqual(written, "save alloco\nexit\n");
        const ended = yield* ending(game.container);
        assert.deepStrictEqual(ended, { exitCode: 0, signalled: false });
      }),
    ),
  );

  it.effect("saves and stops a game the same way on a restart", () =>
    TestLifecycle.world((world) =>
      Effect.gen(function* () {
        const game = yield* runningGame(world);
        yield* TestLifecycle.obeys(game.container, { saves: true, exits: true });
        yield* (yield* UnitReconciler).restart(world.admin, game.unit);
        const written = yield* TestLifecycle.stdinOf(game.container);
        assert.strictEqual(written, "save alloco\nexit\n");
        const after = yield* ending(game.container);
        assert.isFalse(after.signalled);
        const again = yield* TestLifecycle.started(game.unit);
        const running = yield* Effect.flatMap(Engine, (engine) => engine.inspectContainer(again));
        assert.isTrue(running.state.running);
      }),
    ),
  );

  it.effect("lets the game exit normally even when its save timed out", () =>
    TestLifecycle.world((world) =>
      Effect.gen(function* () {
        const game = yield* runningGame(world);
        yield* TestLifecycle.obeys(game.container, { saves: false, exits: true });
        const stopping = yield* Effect.forkChild(
          (yield* UnitReconciler).stop(world.admin, game.unit),
        );
        yield* TestLifecycle.toldOnStdin(game.container, "save alloco\n");
        yield* TestClock.adjust("5 seconds");
        yield* Fiber.join(stopping);
        const written = yield* TestLifecycle.stdinOf(game.container);
        assert.strictEqual(written, "save alloco\nexit\n");
        const ended = yield* ending(game.container);
        assert.deepStrictEqual(ended, { exitCode: 0, signalled: false });
      }),
    ),
  );

  it.effect("signals a game still running once its stop grace passed", () =>
    TestLifecycle.world((world) =>
      Effect.gen(function* () {
        const game = yield* runningGame(world);
        yield* TestLifecycle.obeys(game.container, { saves: true, exits: false });
        const stopping = yield* Effect.forkChild(
          (yield* UnitReconciler).stop(world.admin, game.unit),
        );
        yield* TestLifecycle.toldOnStdin(game.container, "exit\n");
        yield* TestClock.adjust("30 seconds");
        yield* Fiber.join(stopping);
        const ended = yield* ending(game.container);
        assert.deepStrictEqual(ended, { exitCode: 143, signalled: true });
      }),
    ),
  );

  it.effect("signals straight away a server whose recipe says nothing of stopping", () =>
    TestLifecycle.world((world) =>
      Effect.gen(function* () {
        const game = yield* runningGame(world, { plain: true });
        yield* (yield* UnitReconciler).stop(world.admin, game.unit);
        const written = yield* TestLifecycle.stdinOf(game.container);
        assert.strictEqual(written, "");
        const ended = yield* ending(game.container);
        assert.deepStrictEqual(ended, { exitCode: 143, signalled: true });
      }),
    ),
  );
});
