import { Ownership, Ids } from "@alloco/contract";
import { Logger } from "@alloco/core/observability/Logger.ts";
import * as ConsoleBrokerLayer from "@alloco/runtime/console/ConsoleBroker.ts";
import { ConsoleBroker } from "@alloco/runtime/console/ConsoleBroker.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { EngineOffline } from "@alloco/runtime/engine/EngineErrors.ts";
import type { ContainerId } from "@alloco/runtime/engine/EngineTypes.ts";
import * as FakeEngine from "@alloco/runtime/engine/FakeEngine.ts";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import { assert, layer } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import * as ConsoleAttach from "./ConsoleAttach.ts";
import type { UnitView } from "./reconciler/UnitViews.ts";
import { UnitReconciler } from "./UnitReconciler.ts";

const IMAGE = "alloco/game:1";

const reasonOf = (reason: unknown) => (typeof reason === "string" ? reason : "none");

const container = Effect.fn("container")(function* (name: string) {
  const control = yield* FakeEngine.FakeEngineControl;
  const engine = yield* Engine;
  yield* control.addImage(IMAGE);
  const id = yield* engine.createContainer({
    name,
    kind: "server",
    image: IMAGE,
    user: { uid: Ownership.containerUid(1000), gid: Ownership.containerGid(1000) },
    resources: { cpuMillis: 1000, memoryBytes: 512 * 1024 * 1024 },
    network: { mode: "none" },
    console: true,
  });
  yield* engine.startContainer(id);
  return id;
});

/** A unit alloco recorded running in `containerId`. */
const running = Effect.fn("running")(function* (containerId: ContainerId) {
  const view: UnitView = {
    unitId: yield* Ids.make("unt"),
    wanted: "running",
    state: "running",
    cause: null,
    since: 0,
    containerId,
    run: { runId: yield* Ids.make("run"), containerId, generation: 1, engineStartedAt: 0n },
    readyAt: 0,
    starting: false,
  };
  return view;
});

type Views = SubscriptionRef.SubscriptionRef<ReadonlyMap<Ids.UnitId, UnitView>>;

/** The reconciler as the console follows it: its views alone, set by the test. */
const viewsOf = (ref: Views) => {
  const unused = Effect.die("not a views operation");
  return Layer.succeed(
    UnitReconciler,
    UnitReconciler.of({
      boot: unused,
      engineBack: unused,
      start: () => unused,
      stop: () => unused,
      restart: () => unused,
      cancelWait: () => unused,
      startFor: () => unused,
      startAllFor: () => unused,
      stopFor: () => unused,
      restartFor: () => unused,
      whilePaused: () => unused,
      pauseFor: () => unused,
      unpauseFor: () => unused,
      ensureNetwork: () => unused,
      retired: () => unused,
      stopForDiskLimit: () => unused,
      sweep: unused,
      reconcile: () => unused,
      wake: () => unused,
      strays: unused,
      dispatch: unused,
      startsPending: unused,
      oomSample: () => Effect.void,
      view: (unitId) =>
        Effect.map(SubscriptionRef.get(ref), (found) => Option.fromNullishOr(found.get(unitId))),
      views: SubscriptionRef.get(ref),
      changes: SubscriptionRef.changes(ref),
      reconcileAll: Effect.void,
      activity: unused,
    }),
  );
};

const put = (ref: Views, units: ReadonlyArray<UnitView>) =>
  SubscriptionRef.set(ref, new Map(units.map((unit) => [unit.unitId, unit])));

layer(BunFileSystem.layer, { buildPerTest: true })("units/ConsoleAttach", (it) => {
  it.effect("attaches again when the attach ended while the same run goes on", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-attach-" });
      const base = yield* Layer.build(FakeEngine.layer());
      const id = yield* Effect.provideContext(container("lost-stream"), base);
      const engine = Context.get(base, Engine);
      const close = yield* Deferred.make<void>();
      const attaches = yield* Ref.make(0);
      const gated = Context.add(
        base,
        Engine,
        Engine.of({
          ...engine,
          // The first attach's stream ends while the container runs on, as a dropped socket's.
          attach: (target) =>
            Effect.zipWith(
              Ref.updateAndGet(attaches, (n) => n + 1),
              engine.attach(target),
              (n, session) =>
                n === 1
                  ? {
                      ...session,
                      output: close.pipe(Deferred.await, Stream.fromEffect, Stream.drain),
                    }
                  : session,
            ),
        }),
      );
      const views = yield* SubscriptionRef.make<ReadonlyMap<Ids.UnitId, UnitView>>(new Map());
      const zone = ConsoleAttach.layer.pipe(
        Layer.provideMerge(ConsoleBrokerLayer.layer({ consoleDir: dir })),
        Layer.provideMerge(viewsOf(views)),
        Layer.provide(Layer.succeed(Logger, Logger.of({ emit: () => Effect.void }))),
        Layer.provide(Layer.succeedContext(gated)),
      );
      yield* Effect.gen(function* () {
        const broker = yield* ConsoleBroker;
        const unit = yield* running(id);
        yield* put(views, [unit]);
        const attached = yield* broker.awaitAttached(unit.unitId, 1000);
        assert.isTrue(attached);
        yield* Deferred.succeed(close, undefined);
        yield* TestClock.adjust("2 minutes");
        const active = yield* broker.active(unit.unitId);
        assert.isTrue(Option.isSome(active), "attached again to the same run");
      }).pipe(Effect.provide(zone));
    }),
  );

  it.effect("attaches again on a backoff after a transient failure, while the run lasts", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-attach-" });
      const base = yield* Layer.build(FakeEngine.layer());
      const id = yield* Effect.provideContext(container("flaky"), base);
      const engine = Context.get(base, Engine);
      const failing = yield* Ref.make(2);
      const gated = Context.add(
        base,
        Engine,
        Engine.of({
          ...engine,
          attach: (target) =>
            Effect.flatMap(
              Ref.getAndUpdate(failing, (left) => Math.max(0, left - 1)),
              (left) =>
                left > 0
                  ? Effect.fail(EngineOffline.make({ operation: "attach", cause: "reset" }))
                  : engine.attach(target),
            ),
        }),
      );
      const views = yield* SubscriptionRef.make<ReadonlyMap<Ids.UnitId, UnitView>>(new Map());
      const zone = ConsoleAttach.layer.pipe(
        Layer.provideMerge(ConsoleBrokerLayer.layer({ consoleDir: dir })),
        Layer.provideMerge(viewsOf(views)),
        Layer.provide(Layer.succeed(Logger, Logger.of({ emit: () => Effect.void }))),
        Layer.provide(Layer.succeedContext(gated)),
      );
      const context = yield* Layer.build(zone);
      yield* Effect.provideContext(
        Effect.gen(function* () {
          const broker = yield* ConsoleBroker;
          const unit = yield* running(id);
          yield* put(views, [unit]);
          const settle = Effect.repeat(Effect.yieldNow, { times: 1000 });
          yield* settle;
          const first = yield* broker.active(unit.unitId);
          assert.isTrue(Option.isNone(first));
          yield* TestClock.adjust("1 second");
          yield* settle;
          const second = yield* broker.active(unit.unitId);
          assert.isTrue(Option.isNone(second), "the second try fails too");
          yield* TestClock.adjust("2 seconds");
          const attached = yield* broker.active(unit.unitId).pipe(
            Effect.tap(() => Effect.yieldNow),
            Effect.repeat({ until: Option.isSome, times: 10_000 }),
          );
          assert.deepStrictEqual(attached, Option.some({ containerId: id, generation: 1 }));
        }),
        context,
      );
    }),
  );

  it.effect("attaches every other unit while one unit's attach hangs, then gives up on it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-attach-" });
      const base = yield* Layer.build(FakeEngine.layer());
      const ids = yield* Effect.provideContext(
        Effect.all([container("wedged"), container("fine")], { concurrency: 1 }),
        base,
      );
      const [wedged, fine] = ids;
      const hang = yield* Deferred.make<void>();
      const engine = Context.get(base, Engine);
      const gated = Context.add(
        base,
        Engine,
        Engine.of({
          ...engine,
          attach: (id) =>
            id === wedged
              ? Effect.andThen(Deferred.await(hang), engine.attach(id))
              : engine.attach(id),
        }),
      );
      const logged = yield* Ref.make<ReadonlyArray<string>>([]);
      const logger = Layer.succeed(
        Logger,
        Logger.of({
          emit: (event, fields) =>
            Ref.update(logged, (all) => [...all, `${event}:${reasonOf(fields["reason"])}`]),
        }),
      );
      const views = yield* SubscriptionRef.make<ReadonlyMap<Ids.UnitId, UnitView>>(new Map());
      const zone = ConsoleAttach.layer.pipe(
        Layer.provideMerge(ConsoleBrokerLayer.layer({ consoleDir: dir })),
        Layer.provideMerge(viewsOf(views)),
        Layer.provide(logger),
        Layer.provide(Layer.succeedContext(gated)),
      );
      const context = yield* Layer.build(zone);
      yield* Effect.provideContext(
        Effect.gen(function* () {
          const broker = yield* ConsoleBroker;
          const stuck = yield* running(wedged);
          const other = yield* running(fine);
          yield* put(views, [stuck, other]);

          const attached = yield* broker.active(other.unitId).pipe(
            Effect.tap(() => Effect.yieldNow),
            Effect.repeat({ until: Option.isSome, times: 10_000 }),
          );
          assert.deepStrictEqual(attached, Option.some({ containerId: fine, generation: 1 }));
          const pending = yield* broker.active(stuck.unitId);
          assert.isTrue(Option.isNone(pending));

          yield* TestClock.adjust("30 seconds");
          const timedOut = yield* Ref.get(logged).pipe(
            Effect.tap(() => Effect.yieldNow),
            Effect.repeat({
              until: (all) => all.includes("console.attach.failed:timeout"),
              times: 10_000,
            }),
          );
          assert.include(timedOut, "console.attach.failed:timeout");
        }),
        context,
      );
    }),
  );
});
