/**
 * Run ownership against the live engine: Docker reuses a container's id across its runs, and only
 * its inspected `StartedAt` names a run.
 */
import { Ids } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";
import * as Str from "effect/String";

import { Engine } from "#engine/Engine.ts";
import { Label } from "#engine/Labels.ts";
import { ContainerId } from "#engine/Objects.ts";
import * as EngineTime from "#lifecycle/EngineTime.ts";
import * as TestLifecycle from "#lifecycle/TestLifecycle.ts";
import { UnitReconciler } from "#lifecycle/UnitReconciler.ts";
import * as TestOps from "#ops/TestOps.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as TestStore from "#store/TestStore.ts";

import * as TestNode from "../TestNode.ts";
import { volumeIn } from "../TestNode.ts";
import * as Lab from "./Lab.ts";

class NotYet extends Schema.TaggedError<NotYet>()("NotYet", { detail: Schema.String }) {}

/** Each run as SQLite holds it: generation, still open, cause, external. */
const runsOf = (unitId: Ids.UnitId) =>
  Effect.flatMap(ReadDb, (readDb) =>
    readDb.read(
      SqlClient.SqlClient.use(
        (sql) =>
          sql`SELECT generation, exited_at IS NULL, cause, 0 FROM run WHERE unit_id = ${unitId} ORDER BY generation`
            .values,
      ),
    ),
  );

const runsAre = Effect.fn("runsAre")(function* (
  unitId: Ids.UnitId,
  expected: ReadonlyArray<ReadonlyArray<unknown>>,
) {
  const actual = yield* Effect.flatMap(runsOf(unitId), Lab.encodeJson);
  const wanted = yield* Lab.encodeJson(expected);
  if (actual !== wanted) return yield* NotYet.make({ detail: actual });
});

/** How many History entries of `verb` the unit has. */
const historyVerbs = Effect.fn("historyVerbs")(function* (unitId: Ids.UnitId, verb: string) {
  const rows = yield* (yield* ReadDb).read(
    SqlClient.SqlClient.use(
      (sql) => sql`SELECT 1 FROM history_entry WHERE unit_id = ${unitId} AND verb = ${verb}`.values,
    ),
  );
  return rows.length;
});

const serverOf = Effect.fn("serverOf")(function* (unitId: Ids.UnitId) {
  const engine = yield* Engine;
  const [server] = yield* engine.listContainers({ [Label.unit]: unitId, [Label.kind]: "server" });
  if (server === undefined) return yield* Effect.die("the unit has no server container");
  return server.id;
});

/** The run memory holds is the run Docker runs: same generation, same `StartedAt`. */
const runsNow = Effect.fn("runsNow")(function* (unitId: Ids.UnitId, generation: number) {
  const runtime = yield* Effect.flatMap(
    Effect.flatMap(UnitReconciler, (reconciler) => reconciler.view(unitId)),
    Effect.fromOption,
  );
  const run = runtime.run;
  if (run === null || run.generation !== generation || runtime.starting) {
    return yield* NotYet.make({ detail: `generation ${run?.generation ?? "none"}` });
  }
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
  return [
    { unitId: first.id, container: yield* serverOf(first.id) },
    { unitId: second.id, container: yield* serverOf(second.id) },
  ] as const;
});

const stopped = (unitId: Ids.UnitId) => TestLifecycle.stopNow(unitId, "Stopped by the lab.");

layer(TestStore.platform, { excludeTestServices: true })("Lab: run ownership", (it) => {
  it.effect(
    "respects a manual Docker stop, reverses an unadmitted start, and adopts a manual restart",
    () =>
      Lab.live(() =>
        Effect.gen(function* () {
          const [manualStop, manualRestart] = yield* echoUnits;
          yield* Lab.eventually(runsNow(manualStop.unitId, 1));
          yield* Lab.eventually(runsNow(manualRestart.unitId, 1));

          yield* Lab.docker(["stop", "--time", "0", manualStop.container]);
          yield* Lab.eventually(runsAre(manualStop.unitId, [[1, 0, "manual stop", 0]]));
          yield* Lab.eventually(
            Effect.gen(function* () {
              if ((yield* TestOps.heldCpu(manualStop.unitId)) !== undefined)
                return yield* NotYet.make({ detail: "still counted against the budget" });
            }),
          );
          yield* Lab.docker(["start", manualStop.container]);
          yield* Lab.eventually(
            Effect.gen(function* () {
              const found = yield* (yield* Engine).inspectContainer(manualStop.container);
              if (found.state.running) return yield* NotYet.make({ detail: "drift still running" });
              const rows = yield* (yield* ReadDb).read(
                SqlClient.SqlClient.use(
                  (sql) =>
                    sql`SELECT verb FROM history_entry WHERE unit_id = ${manualStop.unitId} AND verb = 'unit.stopped.drift'`
                      .values,
                ),
              );
              assert.strictEqual(rows.length, 1);
            }),
          );
          yield* Lab.eventually(runsAre(manualStop.unitId, [[1, 0, "manual stop", 0]]));

          yield* Lab.docker(["restart", "--time", "1", manualRestart.container]);
          yield* Lab.eventually(runsNow(manualRestart.unitId, 2));
          yield* Lab.eventually(
            runsAre(manualRestart.unitId, [
              [1, 0, "manual stop", 0],
              [2, 1, null, 0],
            ]),
          );
          const outside = yield* historyVerbs(manualRestart.unitId, "unit.restarted.outside");
          const halted = yield* historyVerbs(manualRestart.unitId, "unit.halted");
          assert.deepStrictEqual([outside, halted], [1, 0], "no crash counted");
          // Its console comes back with it.
          yield* Lab.ask(manualRestart.unitId, "back", "echo:back");
          const counted = yield* TestOps.heldCpu(manualRestart.unitId);
          assert.isDefined(counted);
          yield* Lab.noLockOrderViolations;
        }),
      ),
  );

  it.effect("judges a docker restart and a docker stop by hand made while alloco was down", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const persisted = {
        root: yield* Lab.scratch("node-"),
        store: yield* Lab.scratch("store-"),
      };
      yield* fs.chmod(persisted.store, 0o700);
      const { restarted, stopped: byHand } = yield* Lab.live(
        () =>
          Effect.gen(function* () {
            const [restarted, stopping] = yield* echoUnits;
            yield* Lab.eventually(runsNow(restarted.unitId, 1));
            yield* Lab.eventually(runsNow(stopping.unitId, 1));
            return { restarted, stopped: stopping };
          }),
        { ...persisted, keep: true },
      );
      // alloco is down: a person restarts one server and stops the other.
      yield* Lab.docker(["restart", "--time", "1", restarted.container]);
      yield* Lab.docker(["stop", "--time", "1", byHand.container]);
      yield* Lab.live(
        () =>
          Effect.gen(function* () {
            yield* Lab.eventually(runsNow(restarted.unitId, 2));
            yield* Lab.eventually(
              runsAre(restarted.unitId, [
                [1, 0, "manual stop", 0],
                [2, 1, null, 0],
              ]),
            );
            const outside = yield* historyVerbs(restarted.unitId, "unit.restarted.outside");
            assert.strictEqual(outside, 1);
            yield* Lab.ask(restarted.unitId, "back", "echo:back");

            yield* Lab.eventually(runsAre(byHand.unitId, [[1, 0, "manual stop", 0]]));
            yield* Lab.eventually(
              Effect.gen(function* () {
                const view = yield* Effect.flatMap(
                  Effect.flatMap(UnitReconciler, (reconciler) => reconciler.view(byHand.unitId)),
                  Effect.fromOption,
                );
                if (view.wanted !== "stopped" || view.state !== "stopped") {
                  return yield* NotYet.make({ detail: `${view.wanted}/${view.state}` });
                }
              }),
            );
            const found = yield* (yield* Engine).inspectContainer(byHand.container);
            assert.isFalse(found.state.running, "a stop by hand stays a stop");
            const stoppedOutside = yield* historyVerbs(byHand.unitId, "unit.stopped.outside");
            assert.strictEqual(stoppedOutside, 1);
            yield* Lab.noLockOrderViolations;
          }),
        persisted,
      );
    }),
  );

  it.effect("pulls by its digest a pinned image Docker no longer has, on the next start", () =>
    Lab.live(() =>
      Effect.gen(function* () {
        const scene = yield* Lab.setUp("/etc/eula.txt");
        // The lab removes the image by id. Give it its own config so the
        // removal cannot evict images used by other labs on this engine.
        const local = yield* Lab.build(
          "alloco-lab/pinned",
          "FROM alpine:3.21\nLABEL alloco.lab=pinned\n",
        );
        const image = yield* Lab.served(local, "alloco-lab/pinned");
        const unit = yield* TestNode.created(scene, {
          name: "pinned",
          kind: "app",
          process: {
            image,
            user: { uid: 1000, gid: 1000 },
            entrypoint: ["sleep"],
            cmd: ["3600"],
            stopGraceSeconds: 1,
          },
          start: true,
        });
        yield* Lab.eventually(runsNow(unit.id, 1));
        const first = yield* serverOf(unit.id);
        const pinned = yield* Effect.map(
          Lab.docker(["inspect", "--format", "{{.Config.Image}}", first]),
          Str.trim,
        );
        assert.include(pinned, "@sha256:", "the server runs its image by digest");

        // As on a node restored onto a new host: neither its container nor its image is here.
        yield* stopped(unit.id);
        const imageId = yield* Lab.imageId(pinned);
        yield* Lab.docker(["rm", "--force", first]);
        yield* Lab.docker(["rmi", "--force", imageId]);
        const gone = yield* Lab.dockerRun(["image", "inspect", pinned]);
        assert.notStrictEqual(gone.code, 0, "the image is gone");

        yield* Effect.flatMap(UnitReconciler, (reconciler) =>
          reconciler.startFor(unit.id, { operationId: null }),
        );
        yield* Lab.eventually(runsNow(unit.id, 2));
        const again = yield* serverOf(unit.id);
        const made = yield* Effect.map(
          Lab.docker(["inspect", "--format", "{{.Config.Image}}", again]),
          Str.trim,
        );
        assert.strictEqual(made, pinned, "made again from the digest it pulled");
        yield* stopped(unit.id);
      }),
    ),
  );
});
