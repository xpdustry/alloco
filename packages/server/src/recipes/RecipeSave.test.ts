import { Ids, Ownership } from "@alloco/contract";
import * as ConsoleBroker from "@alloco/runtime/console/ConsoleBroker.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import type { ContainerId } from "@alloco/runtime/engine/EngineTypes.ts";
import * as FakeEngine from "@alloco/runtime/engine/FakeEngine.ts";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as RecipeSave from "./RecipeSave.ts";

const IMAGE = "eclipse-temurin@sha256:2";
const UNIT = Ids.UnitId.make("unt_01jz0000000000000000000000");
const SAVE = "save-all flush";
const LIFECYCLE = {
  save: { command: SAVE, doneLine: "Saved the game", timeoutMs: 60_000 },
  stop: ["say bye", "stop"],
};

const consoles = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const consoleDir = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-recipe-" });
    return ConsoleBroker.layer({ consoleDir });
  }),
).pipe(Layer.provideMerge(FakeEngine.layer()));

const running = Effect.gen(function* () {
  const engine = yield* Engine;
  yield* (yield* FakeEngine.FakeEngineControl).addImage(IMAGE);
  const id = yield* engine.createContainer({
    name: "server",
    kind: "server",
    image: IMAGE,
    user: { uid: Ownership.containerUid(1000), gid: Ownership.containerGid(1000) },
    resources: { cpuMillis: 1000, memoryBytes: 1024 ** 3 },
    network: { mode: "none" },
    console: true,
  });
  yield* engine.startContainer(id);
  yield* (yield* ConsoleBroker.ConsoleBroker).attach(UNIT, id, 1);
  return id;
});

const say = (id: ContainerId, text: string) =>
  FakeEngine.FakeEngineControl.use((control) =>
    control.writeOutput(id, { stream: "stdout", chunk: new TextEncoder().encode(`${text}\n`) }),
  );

/** Saves and stops the server, doing `meanwhile` once it was asked: what came of it, and what it was sent. */
const stopped = Effect.fn("stopped")(function* <E, R>(
  id: ContainerId,
  meanwhile: Effect.Effect<unknown, E, R>,
) {
  const broker = yield* ConsoleBroker.ConsoleBroker;
  const live = yield* broker.subscribe(UNIT);
  const saving = yield* RecipeSave.saveAndStop(broker, UNIT, LIFECYCLE, {
    containerId: id,
    generation: 1,
  }).pipe(Effect.result, Effect.forkChild);
  yield* live.pipe(
    Stream.filter(({ stream }) => stream === "stdin"),
    Stream.take(1),
    Stream.runDrain,
  );
  yield* Effect.replicateEffect(Effect.yieldNow, 16);
  yield* meanwhile;
  const outcome = yield* Fiber.join(saving);
  const sent = yield* (yield* FakeEngine.FakeEngineControl).stdinOf(id);
  return {
    problem: Result.isFailure(outcome) ? outcome.failure.message : undefined,
    sent: sent.map((bytes) => new TextDecoder().decode(bytes).trim()),
  };
});

layer(BunFileSystem.layer, { buildPerTest: true })("recipes/RecipeSave", (it) => {
  it.effect("waits for the line that follows its save, then stops", () =>
    Effect.gen(function* () {
      const id = yield* running;
      yield* say(id, "Saved the game");
      const { problem, sent } = yield* stopped(id, say(id, "Saved the game"));
      assert.isUndefined(problem);
      assert.deepStrictEqual(sent, [SAVE, "say bye", "stop"]);
    }).pipe(Effect.provide(consoles)),
  );

  it.effect("stops a server that never confirms, and says so", () =>
    Effect.gen(function* () {
      const id = yield* running;
      const { problem, sent } = yield* stopped(id, TestClock.adjust("60 seconds"));
      assert.include(problem, "did not confirm its save");
      assert.deepStrictEqual(sent, [SAVE, "say bye", "stop"]);
    }).pipe(Effect.provide(consoles)),
  );

  it.effect("does not take a line that could answer someone's earlier save", () =>
    Effect.gen(function* () {
      const id = yield* running;
      yield* (yield* ConsoleBroker.ConsoleBroker).write(UNIT, SAVE);
      const { problem, sent } = yield* stopped(id, say(id, "Saved the game"));
      assert.include(problem, "earlier save");
      assert.deepStrictEqual(sent, [SAVE, SAVE, "say bye", "stop"]);
    }).pipe(Effect.provide(consoles)),
  );
});
