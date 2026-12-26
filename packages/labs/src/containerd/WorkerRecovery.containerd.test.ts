import { Access, Ids, Ownership } from "@alloco/contract";
import * as EventBus from "@alloco/core/events/EventBus.ts";
import * as VolumeStartLocks from "@alloco/core/locks/VolumeStartLocks.ts";
import * as Engine from "@alloco/runtime/engine/Engine.ts";
import * as KnownSecrets from "@alloco/runtime/engine/KnownSecrets.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import * as WorkerRunner from "@alloco/runtime/worker/WorkerRunner.ts";
import type { WorkerRequest } from "@alloco/runtime/worker/WorkerSpecs.ts";
import * as AccessLayer from "@alloco/server/access/AccessLayer.ts";
import * as TestAccess from "@alloco/server/access/TestAccess.ts";
import * as Journal from "@alloco/server/ops/Journal.ts";
import * as Locks from "@alloco/server/ops/Locks.ts";
import * as StepDefinitions from "@alloco/server/ops/StepDefinitions.ts";
import { TestOperationRunner as OperationRunner } from "@alloco/server/ops/TestOperationRunner.ts";
import * as OperationRunnerLayer from "@alloco/server/ops/TestOperationRunner.ts";
import * as KeyRing from "@alloco/server/store/KeyRing.ts";
import { ReadDb } from "@alloco/server/store/ReadDb.ts";
import { ReadSql } from "@alloco/server/store/ReadSql.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import { assert, layer } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as Lab from "./Lab.ts";

class WorkerNotReady extends Schema.TaggedError<WorkerNotReady>()("WorkerNotReady", {}) {}

const workerEngine = Effect.gen(function* () {
  const installation = `storage-qa-${yield* Ids.make("op")}`;
  return yield* Layer.build(
    WorkerRunner.layer.pipe(
      Layer.provideMerge(
        Lab.engineIn(installation, `/srv/alloco/lab/${installation}`).pipe(
          Layer.provide(KnownSecrets.layerNone),
        ),
      ),
      Layer.provide(Lab.logged),
    ),
  );
});

layer(Lab.platform, { excludeTestServices: true })("Worker restart qualification", (it) => {
  it.effect(
    "refuses a second file change when the task disappeared before the exit was recorded",
    () =>
      Effect.gen(function* () {
        const tools = yield* Lab.toolsImage;
        const engine = yield* workerEngine;
        const fs = yield* FileSystem.FileSystem;
        const volume = yield* Lab.scratch("one-change-");
        yield* fs.chown(volume, 1000, 1000);
        const request: WorkerRequest = {
          operationId: yield* Ids.make("op"),
          stepIdx: 0,
          kind: "file-helper",
          image: tools,
          command: ["sh", "-ec", "echo once >> /v/effects"],
          user: { uid: Ownership.containerUid(1000), gid: Ownership.containerGid(1000) },
          mounts: [{ type: "folder", source: volume, target: "/v" }],
        };
        yield* Effect.gen(function* () {
          const runner = yield* WorkerRunner.WorkerRunner;
          const recorded = yield* Deferred.make<WorkerRunner.WorkerCheckpoint>();
          const lost = yield* runner
            .run(request, {
              beforeStart: Effect.fnUntraced(function* (containerId, deadlineAt) {
                const phase = yield* runner.inspectPhase(containerId).pipe(Effect.orDie);
                assert.strictEqual(phase, "created");
                yield* Deferred.succeed(recorded, { phase: "started", containerId, deadlineAt });
              }),
              onExited: () => WorkerNotReady.make({}),
            })
            .pipe(Effect.flip);
          assert.strictEqual(lost._tag, "WorkerNotReady");
          const saved = yield* Deferred.await(recorded);
          yield* Lab.ctr(["tasks", "rm", saved.containerId]);
          const refused = yield* Effect.flip(runner.resume(request, saved));
          assert.strictEqual(refused._tag, "WorkerVanished");
          const effects = yield* fs.readFileString(`${volume}/effects`);
          assert.strictEqual(effects, "once\n");
        }).pipe(Effect.ensuring(Effect.orDie(Lab.teardown())), Effect.provideContext(engine));
      }),
  );

  it.effect("kills an overdue TERM-ignoring worker on boot and records one truthful timeout", () =>
    Effect.gen(function* () {
      const tools = yield* Lab.toolsImage;
      const engine = yield* workerEngine;
      const live = yield* Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const volume = yield* Lab.scratch("overdue-worker-");
        yield* fs.chown(volume, 1000, 1000);
        yield* fs.chmod(volume, 0o700);
        const directory = yield* TestStore.dataDir;
        const registry: StepDefinitions.StepRegistry = {
          steps: {
            copy: StepDefinitions.define(
              StepDefinitions.spec("copy", Schema.Unknown, Schema.Never),
              {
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
                      user: {
                        uid: Ownership.containerUid(1000),
                        gid: Ownership.containerGid(1000),
                      },
                      mounts: [{ type: "folder", source: volume, target: "/v" }],
                      deadlineMs: 1_000,
                    })
                    .pipe(Effect.asVoid),
                cleanup: () =>
                  fs.remove(`${volume}/partial.work`, { force: true }).pipe(Effect.orDie),
              },
            ),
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
                  ReadSql.use(
                    (sql) =>
                      sql`
              SELECT checkpoint_json FROM operation_step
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
        // oxlint-disable-next-line alloco/no-real-time-wait-in-tests -- the real worker must outlive its absolute deadline while the node runtime is closed.
        yield* Effect.sleep("1500 millis");
        const downMs = (yield* Clock.currentTimeMillis) - downAt;
        const liveEngine = yield* Engine.Engine;
        const containers = yield* liveEngine.listContainers({ [Label.operation]: first.id });
        assert.lengthOf(containers, 1);
        const container = containers[0];
        assert.isDefined(container);
        assert.strictEqual(container.id, first.worker.containerId);
        const before = yield* liveEngine.inspectContainer(container.id);
        assert.isTrue(
          before.state.running,
          "without the node, nothing enforces the worker's deadline",
        );
        const shim = yield* Lab.host("ps", ["-o", "ppid=", "-p", String(before.state.pid)]);
        const command = yield* Lab.host("ps", ["-o", "args=", "-p", shim]);
        assert.include(command, "containerd-shim");
        const runner = yield* WorkerRunner.WorkerRunner;
        yield* Effect.acquireUseRelease(
          Lab.host("kill", ["-STOP", shim]),
          () =>
            Effect.gen(function* () {
              const error = yield* Effect.flip(runner.inspectPhase(container.id));
              assert.strictEqual(error._tag, "EngineOffline");
            }),
          () => Lab.host("kill", ["-CONT", shim]).pipe(Effect.orDie),
        );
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
      }).pipe(Effect.ensuring(Effect.orDie(Lab.teardown())), Effect.provideContext(engine));
      return live;
    }),
  );
});
