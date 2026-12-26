/**
 * Run ownership against the live engine: a container keeps its id across its runs, and only its
 * `startedAt` names a run.
 */
import { Ids } from "@alloco/contract";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { ContainerId } from "@alloco/runtime/engine/EngineTypes.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import * as TestOps from "@alloco/server/ops/TestOps.ts";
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
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as TestNode from "#TestNode.ts";
import { volumeIn } from "#TestNode.ts";

import * as Lab from "./Lab.ts";

class NotYet extends Schema.TaggedError<NotYet>()("NotYet", { detail: Schema.String }) {}

/** Each run as SQLite holds it: generation, still open, cause, external. */
const runsOf = (unitId: Ids.UnitId) =>
  Effect.flatMap(ReadDb, (readDb) =>
    readDb.read(
      ReadSql.use(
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
    ReadSql.use(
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

/** The run memory holds is the run containerd runs: same generation, same `StartedAt`. */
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
  return {
    admin: scene.admin,
    killed: { unitId: first.id, container: yield* serverOf(first.id) },
    stopped: { unitId: second.id, container: yield* serverOf(second.id) },
  };
});

layer(Lab.platform, { excludeTestServices: true })("Lab: run ownership", (it) => {
  it.effect("starts a server someone killed again, and stops one someone started by hand", () =>
    Lab.live(() =>
      Effect.gen(function* () {
        const { admin, killed, stopped } = yield* echoUnits;
        yield* Lab.eventually(runsNow(killed.unitId, 1));
        yield* Lab.eventually(runsNow(stopped.unitId, 1));

        yield* Lab.kill(killed.container);
        yield* Lab.eventually(runsNow(killed.unitId, 2));
        yield* runsAre(killed.unitId, [
          [1, 0, "crash", 0],
          [2, 1, null, 0],
        ]);
        // Its console comes back with it.
        yield* Lab.ask(killed.unitId, "back", "echo:back");
        const counted = yield* TestOps.heldCpu(killed.unitId);
        assert.isDefined(counted);

        yield* TestLifecycle.stopNow(admin, stopped.unitId);
        // The game ends without a console, which `ctr tasks start` would not give it.
        yield* Effect.flatMap(Engine, (engine) => engine.startContainer(stopped.container));
        yield* Lab.eventually(
          Effect.gen(function* () {
            if (yield* Lab.runs(stopped.container)) {
              return yield* NotYet.make({ detail: "drift still running" });
            }
            const verbs = yield* historyVerbs(stopped.unitId, "unit.stopped.drift");
            if (verbs !== 1) return yield* NotYet.make({ detail: `${verbs} drift entries` });
          }),
        );
        yield* Lab.noLockOrderViolations;
      }),
    ),
  );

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
            const { killed: ended, stopped: kept } = yield* echoUnits;
            yield* Lab.eventually(runsNow(ended.unitId, 1));
            yield* Lab.eventually(runsNow(kept.unitId, 1));
            yield* Lab.ask(kept.unitId, "before", "echo:before");
            return { ended, kept };
          }),
        { ...persisted, keep: true },
      );
      yield* Lab.kill(ended.container);
      yield* Lab.live(
        () =>
          Effect.gen(function* () {
            yield* Lab.eventually(runsNow(ended.unitId, 2));
            yield* runsAre(ended.unitId, [
              [1, 0, "crash", 0],
              [2, 1, null, 0],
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
          const hog = yield* Lab.probeServer(scene, {
            name: "hog",
            mode: "hog",
            limits: { cpuMillis: 1000, memoryMiB: 64, pidsLimit: 64 },
          });
          const endsAre = (unitId: Ids.UnitId, expected: ReadonlyArray<string>) =>
            Lab.eventually(
              Effect.gen(function* () {
                const runs = yield* Lab.runsOf(scene, unitId);
                const ends = runs.map((run) => `${run.cause ?? "open"} ${run.exitCode ?? "-"}`);
                if (ends.join() !== expected.join()) {
                  return yield* NotYet.make({ detail: ends.join() });
                }
                return runs;
              }),
              { within: "240 seconds" },
            );

          yield* Lab.eventually(runsNow(killed.id, 1));
          const container = yield* serverOf(killed.id);
          yield* Lab.kill(container);
          const killedBy = yield* Clock.currentTimeMillis;
          yield* Lab.eventually(
            Effect.flatMap(Lab.runs(container), (runs) =>
              runs ? NotYet.make({ detail: "still running" }) : Effect.void,
            ),
          );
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

  it.effect("pulls by its digest a pinned image containerd no longer has, on the next start", () =>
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
        const imageOf = (id: ContainerId) =>
          Effect.flatMap(Engine, (engine) =>
            Effect.map(engine.inspectContainer(id), ({ image }) => image),
          );
        const pinned = yield* imageOf(first);
        assert.include(pinned, "@sha256:", "the server runs its image by digest");

        // As on a node restored onto a new host: neither its container nor its image is here.
        yield* TestLifecycle.stopNow(scene.admin, unit.id);
        yield* Lab.removeByHand(first);
        yield* Lab.removeImage(local);
        const gone = yield* Effect.flip(
          Effect.flatMap(Engine, (engine) => engine.inspectImage(pinned)),
        );
        assert.strictEqual(gone._tag, "EngineNotFound", "the image is gone");

        yield* Effect.flatMap(UnitReconciler, (reconciler) =>
          reconciler.startFor(unit.id, { operationId: null }),
        );
        yield* Lab.eventually(runsNow(unit.id, 2));
        const again = yield* serverOf(unit.id);
        const made = yield* imageOf(again);
        assert.strictEqual(made, pinned, "made again from the digest it pulled");
        yield* TestLifecycle.stopNow(scene.admin, unit.id);
      }),
    ),
  );
});
