import { Access, Ids, Ownership } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import * as AccessLayer from "#access/AccessLayer.ts";
import * as TestAccess from "#access/TestAccess.ts";
import * as Engine from "#engine/Engine.ts";
import { Label } from "#engine/Labels.ts";
import * as EventBus from "#events/EventBus.ts";
import * as VolumeStartLocks from "#locks/VolumeStartLocks.ts";
import * as Journal from "#ops/Journal.ts";
import * as Locks from "#ops/Locks.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import * as OperationRunnerLayer from "#ops/OperationRunner.ts";
import * as Steps from "#ops/Steps.ts";
import * as KeyRing from "#store/KeyRing.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as TestStore from "#store/TestStore.ts";
import * as WorkerRunner from "#worker/WorkerRunner.ts";

import * as Lab from "./Lab.ts";

class WorkerNotReady extends Schema.TaggedError<WorkerNotReady>()("WorkerNotReady", {}) {}

layer(TestStore.platform, { excludeTestServices: true })("Worker restart qualification", (it) => {
  it.effect("kills an overdue TERM-ignoring worker on boot and records one truthful timeout", () =>
    Effect.gen(function* () {
      const tools = yield* Lab.toolsImage;
      const { socket } = yield* Lab.settings;
      const installation = `storage-qa-${yield* Ids.make("op")}`;
      const engine = yield* Layer.build(
        WorkerRunner.layer.pipe(
          Layer.provideMerge(Engine.layer({ installation, socketPath: socket })),
        ),
      );
      const live = yield* Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const volume = yield* Lab.scratch("overdue-worker-");
        yield* fs.chown(volume, 1000, 1000);
        yield* fs.chmod(volume, 0o700);
        const directory = yield* TestStore.dataDir;
        const registry: Steps.StepRegistry = {
          steps: {
            copy: Steps.define(Schema.Unknown, {
              run: (context) =>
                context
                  .runWorker({
                    kind: "file-helper",
                    image: tools,
                    command: [
                      "sh",
                      "-eu",
                      "-c",
                      "trap '' TERM; printf 'once\\n' >> /v/effects.txt; printf partial > /v/partial.work; while :; do sleep 1; done",
                    ],
                    user: { uid: Ownership.containerUid(1000), gid: Ownership.containerGid(1000) },
                    mounts: [{ type: "folder", source: volume, target: "/v" }],
                    deadlineMs: 1_000,
                  })
                  .pipe(Effect.asVoid),
              cleanup: () =>
                fs.remove(`${volume}/partial.work`, { force: true }).pipe(Effect.orDie),
            }),
          },
        };
        const runtime = OperationRunnerLayer.layer(registry).pipe(
          Layer.provideMerge(AccessLayer.layer({ passwordHash: TestAccess.CHEAP_PASSWORD_HASH })),
          Layer.provideMerge(KeyRing.layer({ path: TestStore.keyFile(directory) })),
          Layer.provideMerge(TestStore.database(directory)),
          Layer.provideMerge(EventBus.layer()),
          Layer.provideMerge(VolumeStartLocks.layer),
          Layer.provide(Layer.succeedContext(engine)),
        );
        const first = yield* TestStore.boot(runtime)(
          Effect.gen(function* () {
            const { admin, org } = yield* TestAccess.bootstrapped;
            const project = yield* TestAccess.project(org, "recovery");
            const unit = yield* TestAccess.unit(project, "copy");
            const operationRunner = yield* OperationRunner;
            const id = yield* operationRunner.submit(
              admin,
              "power.restart",
              { unit },
              {
                kind: "test.copy",
                scope: Access.unitScope(unit),
                locks: [Locks.unitLock(unit)],
                steps: [{ tag: "copy", input: {} }],
              },
            );
            yield* Lab.eventually(
              Effect.gen(function* () {
                const readDb = yield* ReadDb;
                const rows = yield* readDb.read(
                  SqlClient.SqlClient.use(
                    (sql) =>
                      sql`
              SELECT checkpoint_json FROM operation_steps
              WHERE operation_id = ${id} AND json_extract(checkpoint_json, '$.worker.phase') = 'started'
            `.values,
                  ),
                );
                if (rows.length !== 1 || !(yield* fs.exists(`${volume}/partial.work`))) {
                  return yield* WorkerNotReady.make({});
                }
              }),
            );
            const readDb = yield* ReadDb;
            const recorded = yield* readDb.read(Journal.readOperation(id));
            if (recorded._tag === "None") return yield* Effect.die("worker operation missing");
            const worker = recorded.value.steps[0]?.checkpoint.worker;
            if (worker?.phase !== "started") return yield* Effect.die("worker was not started");
            return { admin, unit, id, worker };
          }),
        );
        const downAt = yield* Clock.currentTimeMillis;
        // oxlint-disable-next-line alloco/no-real-time-wait-in-tests -- the real Docker process must outlive its absolute deadline while the node runtime is closed.
        yield* Effect.sleep("1500 millis");
        const downMs = (yield* Clock.currentTimeMillis) - downAt;
        const liveEngine = yield* Engine.Engine;
        const containers = yield* liveEngine.listContainers({ [Label.operation]: first.id });
        assert.lengthOf(containers, 1);
        const container = containers[0];
        assert.isDefined(container);
        assert.strictEqual(container.id, first.worker.containerId);
        const before = yield* liveEngine.inspectContainer(container.id);
        assert.isTrue(before.state.running, "without the node, Docker has no worker deadline");
        const effects = yield* fs.readFileString(`${volume}/effects.txt`);
        assert.strictEqual(effects, "once\n");
        yield* TestStore.boot(runtime)(
          Effect.gen(function* () {
            const operationRunner = yield* OperationRunner;
            const adopted = yield* operationRunner.resumeAll;
            assert.deepStrictEqual(adopted, [first.id]);
            const stopped = yield* operationRunner.awaitOperation(first.id);
            assert.strictEqual(stopped.state, "failed");
            assert.include(stopped.error ?? "", "timed out");
            const worker = stopped.steps[0]?.checkpoint.worker;
            assert.isDefined(worker);
            assert.strictEqual(worker?.phase, "timed_out");
            if (worker?.phase !== "timed_out") return;
            assert.strictEqual(worker.containerId, first.worker.containerId);
            assert.strictEqual(worker.deadlineAt, first.worker.deadlineAt);
            assert.isAtLeast(worker.durationMs, 1_500);
            yield* Effect.logInfo("worker recovered after node downtime", {
              durationMs: worker.durationMs,
              deadlineAt: worker.deadlineAt,
              phase: worker.phase,
              runningAfterDowntime: before.state.running,
              configuredDeadlineMs: 1_000,
              nodeDownMs: downMs,
            });
            const effectsAfter = yield* fs.readFileString(`${volume}/effects.txt`);
            const partial = yield* fs.exists(`${volume}/partial.work`);
            assert.strictEqual(effectsAfter, "once\n");
            assert.isFalse(partial);
            const left = yield* liveEngine.listContainers({ [Label.operation]: first.id });
            assert.deepStrictEqual(left, []);
            const readDb = yield* ReadDb;
            const held = yield* readDb.read(Locks.heldKeys);
            assert.deepStrictEqual(held, []);
            const adoptedAfter = yield* operationRunner.resumeAll;
            assert.deepStrictEqual(adoptedAfter, []);
            const useful = yield* operationRunner.submit(
              first.admin,
              "power.restart",
              { unit: first.unit },
              {
                kind: "test.after",
                scope: Access.unitScope(first.unit),
                steps: [],
                locks: [Locks.unitLock(first.unit)],
              },
            );
            const finished = yield* operationRunner.awaitOperation(useful);
            assert.strictEqual(finished.state, "done");
          }),
        );
      }).pipe(
        Effect.provideContext(engine),
        Effect.ensuring(
          Lab.docker(["ps", "-aq", "--filter", `label=${Label.installation}=${installation}`]).pipe(
            Effect.flatMap((ids) =>
              ids === "" ? Effect.void : Lab.docker(["rm", "-f", ...ids.split("\n")]),
            ),
            Effect.asVoid,
            Effect.orDie,
          ),
        ),
      );
      return live;
    }),
  );
});
