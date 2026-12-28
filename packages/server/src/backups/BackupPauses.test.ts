/**
 * How long a backup keeps servers paused, and what a scheduled one does with what it finds: no
 * full disk, slow log or later backup keeps a server paused, and no backup of an unsaved server
 * costs the last saved one.
 */
import { Ids } from "@alloco/contract";
import { VolumeStartLocks } from "@alloco/core/locks/VolumeStartLocks.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { FakeEngineControl } from "@alloco/runtime/engine/FakeEngine.ts";
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as TestAccess from "#access/TestAccess.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import * as Volumes from "#storage/VolumeService.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { FailpointsControl } from "#store/FailpointsControl.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";
import { EngineWatcher } from "#units/EngineWatcher.ts";
import { expectValue } from "#units/TestLifecycle.ts";
import * as TestLifecycle from "#units/TestLifecycle.ts";
import { UnitReconciler } from "#units/UnitReconciler.ts";
import * as VolumeMounters from "#units/VolumeMounters.ts";

import * as BackupScheduler from "./BackupScheduler.ts";
import type { Backups } from "./BackupService.ts";
import * as BackupStepStates from "./BackupStepStates.ts";
import {
  backupRows,
  dyingAt,
  MiB,
  onNode,
  ran,
  recordsOf,
  retainOne,
  type Scene,
  server,
  statesOf,
} from "./TestBackups.ts";

/** Lets every fiber that can go on do so. */
const settle = Effect.replicateEffect(Effect.yieldNow, 500);

layer(TestStore.platform, { buildPerTest: true })("Backup pauses", (it) => {
  it.effect("resumes before reading copy logs and accepts Stop only once the copy commits", () =>
    onNode(function* (scene, backups) {
      const game = yield* server(scene, "paper", "game");
      const control = yield* FakeEngineControl;
      const supervisor = yield* UnitReconciler;
      const stop = supervisor.stop(scene.admin, game);
      const uploading = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      yield* Ref.set(
        scene.script.beforePut,
        Effect.andThen(Deferred.succeed(uploading, undefined), Deferred.await(finish)),
      );
      const logs = yield* control.pauseNext("logs");
      const backing = yield* Effect.forkChild(ran(backups.backup(scene.admin, scene.volume.id)));
      yield* Deferred.await(logs.reached);
      yield* expectValue(statesOf([game]), ["running"]);
      yield* expectValue(TestAccess.refusal(stop), "OperationBusy");
      yield* expectValue(TestAccess.select`SELECT wanted_state FROM unit WHERE id = ${game}`, [
        ["running"],
      ]);
      yield* Deferred.succeed(logs.release, undefined);
      yield* Deferred.await(uploading);
      yield* stop;
      yield* expectValue(statesOf([game]), ["exited"]);
      yield* Deferred.succeed(finish, undefined);
      assert.strictEqual((yield* Fiber.join(backing)).state, "done");
      yield* expectValue(statesOf([game]), ["exited"]);
    }),
  );

  it.effect("starts a server again that crashed as its copy ended, while the upload goes on", () =>
    onNode(function* (scene, backups) {
      const game = yield* server(scene, "paper", "game");
      yield* (yield* EngineWatcher).start;
      const control = yield* FakeEngineControl;
      const uploading = yield* Deferred.make<void>();
      yield* Ref.set(
        scene.script.beforePut,
        Effect.andThen(Deferred.succeed(uploading, undefined), Effect.never),
      );
      const logs = yield* control.pauseNext("logs");
      yield* Effect.forkChild(ran(backups.backup(scene.admin, scene.volume.id)));
      yield* Deferred.await(logs.reached);
      yield* control.exit(yield* TestLifecycle.containerOf(game), { exitCode: 1 });
      yield* TestClock.adjust("3 seconds");
      yield* settle;
      yield* expectValue(statesOf([game]), ["exited"]);
      yield* Deferred.succeed(logs.release, undefined);
      yield* Deferred.await(uploading);
      yield* TestClock.adjust("1 second");
      yield* settle;
      yield* expectValue(statesOf([game]), ["running"]);
    }),
  );

  it.effect("resumes a server whose backup cannot be recorded: the disk is full", () =>
    onNode(function* (scene, backups) {
      const game = yield* server(scene, "paper", "game");
      const failpoints = yield* FailpointsControl;
      const copying = yield* Deferred.make<void>();
      yield* Ref.set(scene.script.duringCopy, () =>
        Effect.andThen(
          failpoints.arm("sqliteFull", Number.POSITIVE_INFINITY),
          Effect.asVoid(Deferred.succeed(copying, undefined)),
        ),
      );
      const backing = yield* Effect.forkChild(ran(backups.backup(scene.admin, scene.volume.id)));
      yield* Deferred.await(copying);
      yield* settle;
      yield* expectValue(statesOf([game]), ["running"]);
      yield* failpoints.disarm("sqliteFull");
      yield* TestClock.adjust("5 minutes");
      assert.strictEqual((yield* Fiber.join(backing)).state, "done");
    }),
  );

  it.effect("resumes a server as its copy's 20 seconds end, not once the worker is gone", () =>
    onNode(function* (scene, backups) {
      const game = yield* server(scene, "paper", "game");
      const control = yield* FakeEngineControl;
      const copying = yield* Deferred.make<void>();
      yield* Ref.set(scene.script.duringCopy, () =>
        Effect.gen(function* () {
          const created = yield* control.created;
          const worker = Arr.last(created);
          if (worker._tag === "Some") yield* control.ignoreStopSignal(worker.value.id);
          yield* Deferred.succeed(copying, undefined);
          return yield* Effect.never;
        }),
      );
      const backing = yield* Effect.forkChild(ran(backups.backup(scene.admin, scene.volume.id)));
      yield* Deferred.await(copying);
      yield* settle;
      yield* TestClock.adjust("19 seconds");
      yield* expectValue(statesOf([game]), ["paused"]);
      yield* TestClock.adjust("1 second");
      yield* settle;
      yield* expectValue(statesOf([game]), ["running"]);
      yield* TestClock.adjust("10 seconds");
      const operation = yield* Fiber.join(backing);
      assert.include(operation.error ?? "", "took too long");
    }),
  );

  it.effect.each([
    { how: "as its copy's time ends", resumes: TestClock.adjust("20 seconds") },
    { how: "as alloco starts again", resumes: VolumeMounters.thawInterrupted },
  ])("resumes a server $how while the engine is offline", ({ resumes }) =>
    onNode(function* (scene, backups) {
      const game = yield* server(scene, "paper", "game");
      const control = yield* FakeEngineControl;
      const copying = yield* Deferred.make<void>();
      yield* Ref.set(scene.script.duringCopy, () =>
        Effect.andThen(Deferred.succeed(copying, undefined), Effect.never),
      );
      yield* Effect.forkChild(ran(backups.backup(scene.admin, scene.volume.id)));
      yield* Deferred.await(copying);
      yield* settle;
      yield* expectValue(statesOf([game]), ["paused"]);
      yield* control.disconnect;
      yield* resumes;
      yield* settle;
      yield* control.reconnect;
      yield* expectValue(statesOf([game]), ["running"]);
    }),
  );

  /** Two servers paused for a copy on a full disk, the second one's freeze never confirmed. */
  const pausedLate = Effect.fn("pausedLate")(function* (scene: Scene, backups: Backups["Service"]) {
    const paper = yield* server(scene, "paper", "game");
    const web = yield* server(scene, "web", "app");
    const control = yield* FakeEngineControl;
    const failpoints = yield* FailpointsControl;
    const container = yield* TestLifecycle.containerOf(web);
    yield* control.freezeLate(container);
    const backing = yield* Effect.forkChild(ran(backups.backup(scene.admin, scene.volume.id)));
    yield* settle;
    const both = statesOf([paper, web]);
    yield* expectValue(both, ["paused", "paused"]);
    yield* failpoints.arm("sqliteFull", Number.POSITIVE_INFINITY);
    return { both, container, backing };
  });

  it.effect("resumes a server whose pause is still under way as the copy's time ends", () =>
    onNode(function* (scene, backups) {
      const control = yield* FakeEngineControl;
      const failpoints = yield* FailpointsControl;
      const { both, backing } = yield* pausedLate(scene, backups);
      const first = yield* control.pauseNext("unpause container");
      yield* TestClock.adjust("20 seconds");
      yield* Deferred.await(first.reached);
      yield* TestClock.adjust("1 second");
      yield* Deferred.succeed(first.release, undefined);
      yield* settle;
      yield* expectValue(both, ["running", "running"]);
      yield* failpoints.disarm("sqliteFull");
      yield* TestClock.adjust("5 minutes");
      assert.include((yield* Fiber.join(backing)).error ?? "", "took too long");
    }),
  );

  it.effect("resumes a server left paused past its copy's time as alloco starts again", () =>
    onNode(function* (scene, backups) {
      const engine = yield* Engine;
      const { both, container } = yield* pausedLate(scene, backups);
      yield* TestClock.adjust("20 seconds");
      yield* settle;
      const freezing = yield* Effect.forkChild(engine.freeze(yield* engine.freezerOf(container)));
      yield* settle;
      yield* Fiber.interrupt(freezing);
      yield* TestClock.adjust("10 minutes");
      yield* expectValue(both, ["running", "paused"]);
      yield* VolumeMounters.thawInterrupted;
      yield* expectValue(both, ["running", "running"]);
    }),
  );

  it.effect("pauses for no third backup before the servers of another run again", () =>
    onNode(function* (scene, backups, operationRunner) {
      const volumes = yield* Volumes.Volumes;
      const control = yield* FakeEngineControl;
      const others = yield* Effect.forEach(
        ["nether", "end"],
        Effect.fnUntraced(function* (name) {
          const made = yield* volumes.create(scene.admin, scene.project.id, {
            name,
            capBytes: 64 * MiB,
            ownerUid: 1000,
            ownerGid: 1000,
          });
          yield* TestLifecycle.prepare(scene.admin, made.id);
          return made.id;
        }),
        { concurrency: 1 },
      );
      const all = [scene.volume.id, ...others];
      const games = yield* Effect.forEach(
        all,
        (volume, index) => server(scene, `game${index}`, "game", { volume }),
        { concurrency: 1 },
      );
      const first = yield* control.pauseNext("unpause container");
      const copies = yield* Ref.make(0);
      const end = yield* Deferred.make<void>();
      yield* Ref.set(scene.script.duringCopy, () =>
        Effect.flatMap(
          Ref.updateAndGet(copies, (n) => n + 1),
          (copy) => (copy === 1 ? Effect.void : Deferred.await(end)),
        ),
      );
      const taken = yield* Effect.forEach(all, (volume) => backups.backup(scene.admin, volume), {
        concurrency: 1,
      });
      yield* Deferred.await(first.reached);
      yield* settle;
      const paused = Arr.filter(yield* statesOf(games), (state) => state === "paused");
      assert.lengthOf(paused, 2, "one still paused after its copy, one copying");
      yield* Deferred.succeed(first.release, undefined);
      yield* Deferred.succeed(end, undefined);
      for (const { operationId } of taken) {
        assert.strictEqual((yield* operationRunner.awaitOperation(operationId)).state, "done");
      }
      yield* expectValue(statesOf(games), ["running", "running", "running"]);
    }),
  );

  /** A game that saves when `saves` says so, and hangs otherwise. */
  const saving = Effect.fn("saving")(function* (scene: Scene) {
    const recipeRevision = yield* TestLifecycle.recipeRevision();
    const game = yield* server(scene, "paper", "game", { recipeRevision });
    const container = yield* TestLifecycle.started(game);
    yield* TestLifecycle.consoleAttached(game);
    return container;
  });

  it.effect("never prunes the last backup a server confirmed its save for", () =>
    onNode(function* (scene, backups) {
      yield* retainOne(scene);
      const container = yield* saving(scene);
      const scheduled = Effect.fn("scheduled")(function* (
        saves: boolean,
        trusted: boolean = saves,
      ) {
        yield* TestClock.adjust("1 hour");
        const from = (yield* TestLifecycle.stdinOf(container)).length;
        const backing = yield* Effect.forkChild(ran(backups.scheduled(scene.volume.id)));
        yield* TestLifecycle.toldOnStdin(container, "save alloco\n", from);
        if (saves) yield* TestLifecycle.print(container, "Saved to world\n");
        // The console's files are written in real time: only a save that never comes may time out.
        while (!saves && backing.pollUnsafe() === undefined) {
          yield* settle;
          yield* TestClock.adjust("1 second");
        }
        const operation = yield* Fiber.join(backing);
        assert.strictEqual(operation.state, "done", operation.error ?? "");
        const [newest] = yield* recordsOf(scene);
        assert.strictEqual(newest?.saveUnconfirmed, !trusted);
        return yield* Effect.map(
          recordsOf(scene),
          Arr.map((record) => record.id),
        );
      });
      const [confirmed] = yield* scheduled(true);
      let kept: ReadonlyArray<Ids.BackupId> = [];
      for (let hour = 0; hour < 3; hour += 1) kept = yield* scheduled(false);
      assert.lengthOf(kept, 2, "the policy keeps one: saves that never succeed add one more");
      assert.include(kept, confirmed);
      const unsure = yield* scheduled(true, false);
      assert.include(unsure, confirmed, "the answer may be for the save that hung before it");
      const after = yield* scheduled(true);
      assert.lengthOf(after, 1, "a newer confirmed one takes its place");
      assert.notInclude(kept, after[0]);
    }),
  );

  it.effect("never waits for a start under way on the volume: it is busy", () =>
    onNode(function* (scene, backups) {
      const locks = yield* VolumeStartLocks;
      const started = yield* Deferred.make<void>();
      const starting = yield* Effect.forkChild(
        locks.withVolumes([scene.volume.id], Deferred.await(started)),
      );
      yield* settle;
      const submitting = yield* Effect.forkChild(Effect.flip(backups.scheduled(scene.volume.id)));
      yield* settle;
      const ended = submitting.pollUnsafe();
      yield* Deferred.succeed(started, undefined);
      yield* Fiber.join(starting);
      assert.isDefined(ended, "it answered while the start held the volume");
      assert.strictEqual((yield* Fiber.join(submitting))._tag, "OperationBusy");
      yield* expectValue(backupRows, []);
    }),
  );

  it.effect("submits nothing for a policy the volume lost while the submission waited", () =>
    onNode(function* (scene, backups) {
      yield* retainOne(scene);
      const commits = yield* CommitCoordinator;
      const writing = yield* Deferred.make<void>();
      const write = yield* Deferred.make<void>();
      const detaching = yield* Effect.forkChild(
        commits.commit(
          WriteSql.use((sql) =>
            Deferred.succeed(writing, undefined).pipe(
              Effect.andThen(Deferred.await(write)),
              Effect.andThen(
                sql`UPDATE volume SET backup_policy_id = NULL WHERE id = ${scene.volume.id}`,
              ),
              Effect.as({ result: undefined }),
            ),
          ),
        ),
      );
      yield* Deferred.await(writing);
      const submitting = yield* Effect.forkChild(Effect.exit(backups.scheduled(scene.volume.id)));
      yield* settle;
      yield* Deferred.succeed(write, undefined);
      yield* Fiber.join(detaching);
      assert.isTrue(Exit.isFailure(yield* Fiber.join(submitting)));
      yield* expectValue(
        TestAccess.select`SELECT count(*) FROM operation WHERE kind = 'volume.backup'`,
        [[0]],
      );
    }),
  );

  it.effect("locks two servers at most while ten volumes are due, and backs up all ten", () =>
    onNode(function* (scene) {
      yield* retainOne(scene);
      const volumes = yield* Volumes.Volumes;
      const others = yield* Effect.forEach(
        Arr.range(2, 10),
        Effect.fnUntraced(function* (index) {
          const made = yield* volumes.create(scene.admin, scene.project.id, {
            name: `world${index}`,
            capBytes: 64 * MiB,
            ownerUid: 1000,
            ownerGid: 1000,
          });
          yield* TestLifecycle.prepare(scene.admin, made.id);
          return made.id;
        }),
        { concurrency: 1 },
      );
      yield* TestStore.write(
        Effect.orDie(
          WriteSql.use(
            (sql) => sql`
              UPDATE volume SET backup_policy_id = (SELECT id FROM backup_policy)
            `,
          ),
        ),
      );
      yield* Effect.forEach(
        [scene.volume.id, ...others],
        (volume, index) => server(scene, `game${index}`, "game", { volume }),
        { concurrency: 1 },
      );
      const end = yield* Ref.make(yield* Deferred.make<void>());
      yield* Ref.set(scene.script.duringCopy, () => Effect.flatMap(Ref.get(end), Deferred.await));
      const { tickOnce } = yield* Effect.provide(
        Effect.service(BackupScheduler.BackupScheduler),
        BackupScheduler.layer(),
      );
      const locked = TestAccess.select`
        SELECT count(*) FROM operation_lock WHERE resource_key LIKE 'unit:%'
      `;
      const operationRunner = yield* OperationRunner;
      const submitted: Array<Ids.VolumeId> = [];
      for (let pass = 0; pass < 5; pass += 1) {
        submitted.push(...(yield* tickOnce));
        yield* settle;
        yield* expectValue(tickOnce, []);
        yield* expectValue(locked, [[2]]);
        yield* Deferred.succeed(yield* Ref.get(end), undefined);
        const running = yield* TestAccess.select`SELECT id FROM operation WHERE state = 'running'`;
        for (const [id] of running) {
          yield* operationRunner.awaitOperation(Ids.OperationId.make(String(id)));
        }
        yield* Ref.set(end, yield* Deferred.make<void>());
      }
      assert.sameMembers(submitted, [scene.volume.id, ...others]);
      yield* expectValue(tickOnce, []);
      yield* expectValue(
        TestAccess.select`SELECT count(DISTINCT volume_id) FROM backup WHERE state = 'done'`,
        [[10]],
      );
      yield* expectValue(locked, [[0]]);
    }),
  );

  it.effect("sends nothing to a destination its policy left while the submission waited", () =>
    onNode(function* (scene, backups) {
      yield* retainOne(scene);
      const commits = yield* CommitCoordinator;
      const writing = yield* Deferred.make<void>();
      const write = yield* Deferred.make<void>();
      const editing = yield* Effect.forkChild(
        commits.commit(
          WriteSql.use((sql) =>
            Deferred.succeed(writing, undefined).pipe(
              Effect.andThen(Deferred.await(write)),
              Effect.andThen(sql`UPDATE backup_policy SET revision = revision + 1`),
              Effect.as({ result: undefined }),
            ),
          ),
        ),
      );
      yield* Deferred.await(writing);
      const submitting = [
        yield* Effect.forkChild(Effect.flip(backups.scheduled(scene.volume.id))),
        yield* Effect.forkChild(Effect.flip(backups.backup(scene.admin, scene.volume.id))),
      ];
      yield* settle;
      yield* Deferred.succeed(write, undefined);
      yield* Fiber.join(editing);
      for (const submitted of submitting) {
        assert.isTrue(Exit.isSuccess(yield* Fiber.await<unknown, unknown>(submitted)));
      }
      yield* expectValue(
        TestAccess.select`SELECT count(*) FROM operation WHERE kind = 'volume.backup'`,
        [[0]],
      );
    }),
  );

  it.effect.each(["during the copy", "during the save"] as const)(
    "does not call a save confirmed that a host reboot cut short %s",
    (when) =>
      onNode(function* (scene, backups) {
        const container = yield* saving(scene);
        const engine = yield* Engine;
        const copying = yield* Deferred.make<void>();
        yield* Ref.set(scene.script.duringCopy, () =>
          Effect.asVoid(Deferred.succeed(copying, undefined)),
        );
        const control = yield* FakeEngineControl;
        yield* dyingAt(
          scene,
          when === "during the copy"
            ? Deferred.await(copying)
            : TestLifecycle.toldOnStdin(container, "save alloco\n").pipe(
                Effect.provideService(FakeEngineControl, control),
              ),
          Effect.orDie(engine.killContainer(container)),
        );
        const backing = yield* Effect.forkChild(ran(backups.backup(scene.admin, scene.volume.id)));
        while (backing.pollUnsafe() === undefined) {
          yield* settle;
          yield* TestClock.adjust("1 second");
        }
        const operation = yield* Fiber.join(backing);
        assert.strictEqual(operation.state, "done", operation.error ?? "");
        assert.include(operation.steps[0]?.checkpoint.note ?? "", "paper");
        const [record] = yield* recordsOf(scene);
        assert.isTrue(record?.saveUnconfirmed);
      }),
  );

  it.effect.each([
    { recipe: true, unconfirmed: true },
    { recipe: false, unconfirmed: false },
  ])(
    "leaves a server alone that someone else paused, unconfirmed if it can save: $recipe",
    ({ recipe, unconfirmed }) =>
      onNode(function* (scene, backups) {
        const recipeRevision = yield* TestLifecycle.recipeRevision();
        const paper = yield* server(scene, "paper", "game", recipe ? { recipeRevision } : {});
        const engine = yield* Engine;
        const container = yield* TestLifecycle.started(paper);
        const status = Effect.map(
          engine.inspectContainer(container),
          (found) => found.state.status,
        ).pipe(Effect.orDie);
        // Outside an operation, the reconciler would resume it at once.
        yield* Ref.set(scene.script.aroundRun, (tag, run) =>
          tag === BackupStepStates.STEPS.copy
            ? Effect.gen(function* () {
                yield* Effect.orDie(engine.pauseContainer(container));
                yield* run;
                const after = yield* status;
                assert.strictEqual(after, "paused");
              })
            : run,
        );
        const operation = yield* ran(backups.backup(scene.admin, scene.volume.id));
        assert.strictEqual(operation.state, "done", operation.error ?? "");
        const [record] = yield* recordsOf(scene);
        assert.strictEqual(record?.saveUnconfirmed, unconfirmed);
      }),
  );

  it.effect("submits nothing for a volume whose server started while the submission waited", () =>
    onNode(function* (scene, backups) {
      yield* retainOne(scene);
      yield* server(scene, "paper", "game");
      yield* TestStore.write(
        Effect.orDie(
          WriteSql.use((sql) => sql`UPDATE run SET ready_at = NULL, ready_by = 1000000000000000`),
        ),
      );
      const refused = yield* Effect.flip(backups.scheduled(scene.volume.id));
      assert.include(refused.message, "still starting");
      const asked = yield* ran(backups.backup(scene.admin, scene.volume.id));
      assert.strictEqual(asked.state, "done", "one a person asks for does not wait");
    }),
  );

  it.effect("does not call a save confirmed when the server's recipe can no longer be read", () =>
    onNode(function* (scene, backups) {
      const recipeRevision = yield* TestLifecycle.recipeRevision("no longer: a recipe");
      yield* server(scene, "paper", "game", { recipeRevision });
      const operation = yield* ran(backups.backup(scene.admin, scene.volume.id));
      assert.strictEqual(operation.state, "done", operation.error ?? "");
      assert.include(operation.steps[0]?.checkpoint.note ?? "", "recipe of paper");
      const [record] = yield* recordsOf(scene);
      assert.isTrue(record?.saveUnconfirmed);
    }),
  );

  it.effect("fails when it cannot tell how a server saves, and pauses nothing", () =>
    onNode(function* (scene, backups) {
      yield* saving(scene);
      const control = yield* FakeEngineControl;
      yield* TestStore.write(
        Effect.orDie(WriteSql.use((sql) => sql`UPDATE unit SET applied_spec_id = NULL`)),
      );
      const operation = yield* ran(backups.backup(scene.admin, scene.volume.id));
      assert.strictEqual(operation.state, "failed");
      assert.include(operation.error ?? "", "Could not read how the server saves");
      assert.notInclude(yield* control.calls, "pause container");
    }),
  );

  it.effect("fails a scheduled backup it cannot measure, in an operation its alert names", () =>
    onNode(function* (scene, backups) {
      yield* retainOne(scene);
      const host = yield* FakeHostControl;
      yield* host.setUsage(scene.volume.allocation?.directory ?? "", {
        bytesUsed: 4096,
        inodesUsed: 2_000_000,
        unmeasured: { reason: "entries", path: "world" },
      });
      const operation = yield* ran(backups.scheduled(scene.volume.id));
      assert.strictEqual(operation.state, "failed");
      assert.include(operation.error ?? "", "more than 2,000,000 files and folders");
      yield* expectValue(
        TestAccess.select`
          SELECT json_extract(detail_json, '$.operation') FROM alert
          WHERE kind = 'backup_failed' AND resolved_at IS NULL
        `,
        [[operation.id]],
      );
    }),
  );
});
