/**
 * Run ownership against the live engine: a container keeps its id across its runs, and only its
 * `startedAt` names a run.
 */
import { Ids } from "@alloco/contract";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { ContainerId } from "@alloco/runtime/engine/EngineTypes.ts";
import { ReadDb } from "@alloco/server/store/ReadDb.ts";
import { ReadSql } from "@alloco/server/store/ReadSql.ts";
import * as EngineTime from "@alloco/server/units/EngineTime.ts";
import * as TestLifecycle from "@alloco/server/units/TestLifecycle.ts";
import { UnitReconciler } from "@alloco/server/units/UnitReconciler.ts";
import { assert, layer } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as TestNode from "#TestNode.ts";
import { volumeIn } from "#TestNode.ts";

import * as Lab from "./Lab.ts";

/** The run memory holds is the run containerd runs: same generation, same `StartedAt`. */
const runsNow = Effect.fn("runsNow")(function* (unitId: Ids.UnitId, generation: number) {
  const run = yield* Lab.until(
    Effect.flatMap(UnitReconciler, (reconciler) => reconciler.view(unitId)),
    Option.exists(({ run, starting }) => run?.generation === generation && !starting),
  ).pipe(
    Effect.flatMap(Effect.fromOption),
    Effect.flatMap((runtime) => Effect.fromNullishOr(runtime.run)),
  );
  const engine = yield* Engine;
  const found = yield* engine.inspectContainer(ContainerId.make(run.containerId));
  assert.isTrue(found.state.running);
  assert.strictEqual(run.engineStartedAt, EngineTime.nanos(found.state.startedAt));
  return run;
});

/** Two echo games in one scene, each on its own volume: the node bootstraps once. */
const echoUnits = Effect.gen(function* () {
  const scene = yield* Lab.setUp("/etc/eula.txt");
  const other = yield* volumeIn(scene, scene.project.id, "world-2", scene.worker);
  const first = yield* Lab.created(scene, Lab.echoGame(scene));
  const second = yield* Lab.created(scene, {
    ...Lab.echoGame(scene),
    name: "echo-2",
    mounts: [{ volumeId: other.id, target: "/data" }],
  });
  return {
    ended: { unitId: first.id, container: yield* Lab.serverOf(first.id) },
    kept: { unitId: second.id, container: yield* Lab.serverOf(second.id) },
  };
});

layer(Lab.platform, { excludeTestServices: true })("Lab: run ownership", (it) => {
  it.effect("starts a server again that ended while alloco was down, and adopts the others", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const persisted = {
        root: yield* Lab.scratch("node-"),
        store: yield* Lab.scratch("store-"),
      };
      yield* fs.chmod(persisted.store, 0o700);
      const { ended, kept } = yield* Lab.live(
        () =>
          Effect.gen(function* () {
            const { ended, kept } = yield* echoUnits;
            yield* runsNow(ended.unitId, 1);
            yield* runsNow(kept.unitId, 1);
            yield* Lab.ask(kept.unitId, "before", "echo:before");
            return { ended, kept };
          }),
        { ...persisted, keep: true },
      );
      yield* Lab.kill(ended.container);
      yield* Lab.live(
        () =>
          Effect.gen(function* () {
            yield* runsNow(ended.unitId, 2);
            const runs = yield* ReadDb.use((readDb) =>
              readDb.read(
                ReadSql.use(
                  (sql) =>
                    sql`SELECT cause, exited_at IS NULL FROM run WHERE unit_id = ${ended.unitId} ORDER BY generation`
                      .values,
                ),
              ),
            );
            assert.deepStrictEqual(runs, [
              ["crash", 0],
              [null, 1],
            ]);
            yield* Lab.ask(ended.unitId, "back", "echo:back");
            yield* runsNow(kept.unitId, 1);
            yield* Lab.ask(kept.unitId, "after", "echo:after");
            const text = yield* Lab.logsOf(kept.container);
            assert.include(text, "echo:before", "the output from before alloco stopped is kept");
            assert.include(text, "echo:after");
            yield* Lab.noLockOrderViolations;
          }),
        persisted,
      );
    }),
  );

  it.effect("reads from containerd how each run ended when no die event comes", () =>
    Lab.live(
      () =>
        Effect.gen(function* () {
          const scene = yield* Lab.setUp("/etc/eula.txt");
          const image = yield* Lab.alpineRuntime;
          const app = (name: string, script: string) =>
            TestNode.created(scene, {
              name,
              kind: "app",
              process: {
                image,
                user: { uid: 1000, gid: 1000 },
                entrypoint: ["sh", "-c"],
                cmd: [script],
                stopGraceSeconds: 1,
              },
              start: true,
            });
          const crashing = yield* app("crashing", "sleep 1; exit 3");
          const killed = yield* app("killed", "sleep 3600");
          const stopped = yield* app("stopped", "sleep 3600");
          const neighbour = yield* app("neighbour", "sleep 3600");
          const hog = yield* Lab.probeServer(scene, {
            name: "hog",
            mode: "hog",
            limits: { cpuMillis: 1000, memoryMiB: 64, pidsLimit: 64 },
          });
          const endsAre = (unitId: Ids.UnitId, expected: ReadonlyArray<string>) =>
            Lab.until(
              Lab.runsOf(scene, unitId),
              (runs) =>
                runs.map((run) => `${run.cause ?? "open"} ${run.exitCode ?? "-"}`).join() ===
                expected.join(),
              { within: "240 seconds" },
            );

          yield* runsNow(killed.id, 1);
          const container = yield* Lab.serverOf(killed.id);
          yield* Lab.kill(container);
          const killedBy = yield* Clock.currentTimeMillis;
          yield* Lab.until(Lab.runs(container), (running) => !running);
          // An operation starts it before any pass has seen that it ended.
          yield* TestLifecycle.startNow(killed.id);
          yield* TestNode.powered(scene, stopped.id, "stop");
          yield* TestNode.powered(scene, stopped.id, "start");
          yield* TestNode.powered(scene, stopped.id, "restart");

          yield* endsAre(stopped.id, ["planned_stop 143", "planned_stop 143", "open -"]);
          const [first] = yield* endsAre(killed.id, ["crash 137", "open -"]);
          assert(first !== undefined && first.exitedAt !== null);
          const exitedAt = DateTime.toEpochMillis(first.exitedAt);
          assert.isBelow(exitedAt, killedBy + 2000, "when it ended, not when alloco saw it");
          yield* endsAre(crashing.id, ["crash 3", "crash 3", "crash 3"]);
          yield* endsAre(hog.unitId, ["oom 137", "oom 137", "oom 137"]);
          yield* endsAre(neighbour.id, ["open -"]);
          for (const unitId of [crashing.id, hog.unitId]) {
            assert.strictEqual((yield* Lab.unitNow(scene, unitId)).observedState, "halted");
          }
        }),
      undefined,
      {
        heard: Stream.filter(({ action }) => action !== "die"),
      },
    ),
  );
});
