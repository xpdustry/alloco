/** What a restore replaces, what it refuses to, and how it leaves servers whichever way it ends. */
import * as NodeFSP from "node:fs/promises";

import { FileMode, Ids, Retention } from "@alloco/contract";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { FakeEngineControl } from "@alloco/runtime/engine/FakeEngine.ts";
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import { HOST_ROOT_GID, HOST_ROOT_UID, hostGid, hostUid } from "@alloco/runtime/host/Ownership.ts";
import * as ProjectQuota from "@alloco/runtime/host/ProjectQuota.ts";
import * as AllocoWorker from "@alloco/runtime/worker/AllocoWorker.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as TestAccess from "#access/TestAccess.ts";
import { Projects } from "#catalog/Projects.ts";
import { Units } from "#catalog/Units.ts";
import { unitLock, volumeLock } from "#ops/Locks.ts";
import { StepFailed } from "#ops/OperationErrors.ts";
import type { StepError } from "#ops/StepDefinitions.ts";
import * as VolumeMounts from "#storage/VolumeMounts.ts";
import * as Volumes from "#storage/Volumes.ts";
import { VolumeWrites } from "#storage/VolumeWrites.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";
import { expectValue } from "#units/TestLifecycle.ts";
import * as TestLifecycle from "#units/TestLifecycle.ts";
import { UnitReconciler } from "#units/UnitReconciler.ts";

import { scratchRootOf } from "./BackupScratch.ts";
import {
  addVolume,
  aroundStep,
  asWritten,
  backupRows,
  backUp,
  ends,
  firstRecord,
  refuses,
  holdStep,
  IMAGE,
  includeManagedFiles,
  keyOf,
  leftOutBy,
  managedEula,
  MiB,
  nothingHeld,
  onNode,
  pause,
  present,
  recordsOf,
  restore,
  retainOne,
  type Scene,
  server,
  settle,
  setFree,
  statesOf,
  takeBackup,
  workersOf,
  write,
} from "./TestBackups.ts";

/** How a restore worker ends: its exit code and result line, or `null` for none. */
interface Said {
  readonly exit: number;
  readonly result: AllocoWorker.Result | null;
}

const refused = (mutated: boolean): Said => ({
  exit: AllocoWorker.EXIT_REFUSED,
  result: { status: "refused", detail: "dev: character devices are refused", mutated },
});
const diskFull = (mutated: boolean): Said => ({
  exit: AllocoWorker.EXIT_DISK_FULL,
  result: { status: "disk_full", detail: "large: no space left on device", mutated },
});
const failed = (mutated?: boolean): Said => ({
  exit: 1,
  result: { status: "failed", detail: "EIO", ...(mutated === undefined ? {} : { mutated }) },
});
const KILLED: Said = { exit: 137, result: null };
const OK: Said = { exit: 0, result: { status: "ok" } };

const tell = ({ script }: Scene, { exit, result }: Said) =>
  Effect.andThen(Ref.set(script.restoreExit, exit), Ref.set(script.restoreResult, result));

const failing = (scene: Scene, step: Parameters<typeof aroundStep>[1], when: "before" | "after") =>
  aroundStep(scene, step, (run) => {
    const fails = StepFailed.make({ reason: `${step} failed` });
    return when === "after" ? Effect.andThen(run, fails) : fails;
  });

const pinned = TestAccess.select`SELECT restore_safety_id FROM volume ORDER BY created_at LIMIT 1`;

const wantedOf = (units: ReadonlyArray<Ids.UnitId>) =>
  Effect.forEach(
    units,
    (unit) =>
      Effect.map(TestAccess.select`SELECT wanted_state FROM unit WHERE id = ${unit}`, (rows) =>
        String(rows[0]?.[0]),
      ),
    { concurrency: 1 },
  );

/** Servers that want to run without a live container: one crashed, one waits for its dependency. */
const startingLater = Effect.fn("startingLater")(function* (scene: Scene) {
  const reconciler = yield* UnitReconciler;
  const units = yield* Units;
  const crashed = yield* server(scene, "crashed", "game");
  const waiting = yield* server(scene, "waiting", "game");
  const dependency = yield* units.create(scene.admin, scene.project.id, {
    name: "database",
    kind: "app",
    limits: { cpuMillis: 500, memoryMiB: 512, pidsLimit: 256 },
  });
  yield* write`
    INSERT INTO unit_dependency (unit_id, starts_after_unit_id) VALUES (${waiting}, ${dependency.id})
  `;
  yield* reconciler.stop(scene.admin, waiting);
  const record = yield* takeBackup(scene);
  yield* reconciler.start(scene.admin, waiting);
  yield* TestLifecycle.unitIs(waiting, (unit) => unit.state === "waiting");
  const container = yield* TestLifecycle.containerOf(crashed);
  yield* TestLifecycle.exits(container, { exitCode: 1 });
  yield* TestLifecycle.unitIs(crashed, (unit) => unit.run === null);
  return { record, later: [crashed, waiting] };
});

layer(TestStore.platform, { buildPerTest: true })("Restores", (it) => {
  it.effect("takes a safety backup, stops every mounter, and restarts those that ran", () =>
    onNode(function* (scene) {
      const writer = yield* server(scene, "paper", "game");
      const reader = yield* server(scene, "viewer", "app", { readOnly: true });
      const servers = [writer, reader];
      const record = yield* takeBackup(scene);
      const stopped: Array<string> = [];
      const context = yield* Effect.context<Engine | FakeEngineControl>();
      yield* Ref.set(
        scene.script.duringRestore,
        Effect.map(statesOf(servers), (states) => {
          stopped.push(...states);
        }).pipe(Effect.provideContext(context)),
      );
      // One paused outside alloco runs again: nothing but an operation freezes it.
      yield* pause(reader);
      yield* ends(restore(scene, record.id, { keepStopped: false }), "done");
      yield* TestLifecycle.recorded;
      yield* expectValue(statesOf(servers), ["running", "running"]);
      yield* ends(restore(scene, record.id, { keepStopped: true }), "done");
      yield* expectValue(statesOf(servers), ["exited", "exited"]);
      assert.deepStrictEqual(stopped, Arr.replicate("exited", 4));
      yield* expectValue(backupRows, [
        ["manual", "done", 1],
        ["safety", "done", 1],
        ["safety", "done", 1],
      ]);
      yield* nothingHeld(scene);
      // A server that returned after the safety backup is stopped again.
      const engine = yield* Engine;
      const container = yield* TestLifecycle.containerOf(writer);
      yield* aroundStep(scene, "replace", (run) =>
        Effect.andThen(Effect.orDie(engine.startContainer(container)), run),
      );
      yield* ends(restore(scene, record.id), "done");
      assert.deepStrictEqual(stopped.slice(4), ["exited", "exited"]);
    }),
  );

  it.effect.each([
    { said: "refused, changing nothing", worker: refused(false), ends: "failed" },
    { said: "out of room, changing nothing", worker: diskFull(false), ends: "failed" },
    { said: "failed, having changed files", worker: failed(true), ends: "needs_attention" },
    { said: "out of room, having changed files", worker: diskFull(true), ends: "needs_attention" },
    { said: "failed, not saying whether", worker: failed(), ends: "needs_attention" },
    { said: "killed, saying nothing", worker: KILLED, ends: "needs_attention" },
    {
      said: "refused, after an attempt that changed files",
      first: diskFull(true),
      worker: refused(false),
      ends: "needs_attention",
    },
    { said: "done, after such an attempt", first: diskFull(true), worker: OK, ends: "done" },
  ] satisfies ReadonlyArray<{ said: string; first?: Said; worker: Said; ends: string }>)(
    "waits for a person only where files may have changed ($said: $ends)",
    (row) =>
      onNode(function* (scene, _backups, runner) {
        const game = yield* server(scene, "paper", "game");
        const { id } = yield* takeBackup(scene);
        yield* tell(scene, row.first ?? row.worker);
        let restored = yield* restore(scene, id, { keepStopped: false });
        if (row.first !== undefined) {
          assert.strictEqual(restored.state, "needs_attention");
          yield* tell(scene, row.worker);
          yield* runner.recover(scene.admin, restored.id, "retry");
          restored = yield* runner.awaitOperation(restored.id);
        }
        assert.strictEqual(restored.state, row.ends, restored.error ?? "");
        const changed = row.ends === "needs_attention";
        yield* expectValue(statesOf([game]), [changed ? "exited" : "running"]);
        const [, safety] = yield* TestAccess.select`SELECT id FROM backup ORDER BY seq`;
        yield* expectValue(pinned, [[changed ? safety?.[0] : null]]);
        if (row.ends === "failed") assert.match(restored.error ?? "", /\nNothing was changed\.$/u);
        if (changed) assert.include(restored.error, "Some files may already be replaced.");
        else yield* nothingHeld(scene);
      }),
  );

  it.effect.each([
    { how: "has no room to stage its archive", at: "check", says: "Not enough disk space" },
    { how: "finds its archive gone", at: "check", says: "" },
    { how: "fetches another archive than was recorded", at: "check", says: "no longer matches" },
    { how: "has its check refuse the archive", at: "check", says: "it lies below motd.txt" },
    { how: "fails to stop its servers", at: "stop", says: "stop failed" },
    { how: "cannot take its safety backup", at: "copy", says: "the volume's backup failed" },
    { how: "cannot store its safety backup", at: "store", says: "store failed" },
    { how: "cannot make its worker", at: "replace", says: "create container" },
  ] as const)("changes nothing and puts servers back when it $how", ({ how, at, says }) =>
    onNode(function* (scene) {
      const engine = yield* FakeEngineControl;
      const host = yield* FakeHostControl;
      const idle = yield* server(scene, "spare", "game");
      const servers = [
        yield* server(scene, "paper", "game"),
        yield* server(scene, "viewer", "app", { readOnly: true }),
        idle,
      ];
      yield* TestLifecycle.stopNow(scene.admin, idle);
      const record = yield* takeBackup(scene);
      const archive = `${scene.backupsDir}/${yield* keyOf(record.id)}`;
      yield* {
        "has no room to stage its archive": aroundStep(scene, "check", (run) =>
          setFree(scene.volumesDir, 0).pipe(
            Effect.provideService(FakeHostControl, host),
            Effect.andThen(run),
          ),
        ),
        "finds its archive gone": Effect.promise(() => NodeFSP.unlink(archive)),
        "fetches another archive than was recorded": Effect.promise(() =>
          NodeFSP.writeFile(archive, "x".repeat(record.sizeBytes ?? 0)),
        ),
        "has its check refuse the archive": Effect.andThen(
          Ref.set(scene.script.checkExit, AllocoWorker.EXIT_REFUSED),
          Ref.set(scene.script.checkResult, {
            status: "refused",
            detail: "motd.txt/sub: it lies below motd.txt, a file alloco manages",
          }),
        ),
        "fails to stop its servers": failing(scene, "stop", "after"),
        "cannot take its safety backup": Ref.set(scene.script.copyExit, 1),
        "cannot store its safety backup": failing(scene, "store", "before"),
        "cannot make its worker": aroundStep(scene, "replace", (run) =>
          Effect.andThen(engine.failNext("create container"), run),
        ),
      }[how];
      const alerts = TestAccess.select`SELECT kind FROM alert`;
      const restored = yield* ends(restore(scene, record.id), "failed", says);
      yield* TestLifecycle.recorded;
      yield* expectValue(statesOf(servers), ["running", "running", "exited"]);
      yield* expectValue(Ref.get(scene.script.restores), 0);
      yield* expectValue(pinned, [[null]]);
      yield* expectValue(alerts, [], "a safety backup's failure is the restore's own");
      yield* expectValue(TestAccess.select`SELECT resource_key FROM operation_lock`, []);
      if (at === "check" || at === "replace") yield* nothingHeld(scene);
      if (at !== "check") return;
      const steps = Arr.map(restored.steps, ({ state }) => state);
      assert.deepStrictEqual(steps.slice(0, 2), ["failed", "cancelled"], "nothing stopped");
      yield* expectValue(backupRows, [["manual", "done", 1]]);
    }),
  );

  it.effect.each([
    { after: "it restored the volume", keepStopped: false, runs: true },
    { after: "it restored the volume", keepStopped: true, runs: false },
    { after: "it replaced nothing", keepStopped: true, runs: true },
    { after: "it was abandoned halfway", keepStopped: false, runs: false },
    { after: "it was abandoned once restored", keepStopped: false, runs: true },
    { after: "it was abandoned once restored", keepStopped: true, runs: false },
    { after: "it was abandoned as servers started", keepStopped: false, runs: true },
    { after: "it was abandoned before it wrote", keepStopped: true, runs: true },
  ] as const)(
    "starts servers, those to start later too, once $after (keep stopped: $keepStopped): $runs",
    ({ after, keepStopped, runs }) =>
      onNode(function* (scene, _backups, runner) {
        const writer = yield* server(scene, "paper", "game");
        const { record, later } = yield* startingLater(scene);
        const servers = [writer, ...later];
        yield* {
          "it restored the volume": Effect.void,
          "it replaced nothing": Ref.set(scene.script.copyExit, 1),
          "it was abandoned halfway": tell(scene, KILLED),
          "it was abandoned once restored": failing(scene, "replace", "after"),
          "it was abandoned as servers started": failing(scene, "start", "before"),
          "it was abandoned before it wrote": failing(scene, "replace", "before"),
        }[after];
        const restored = yield* restore(scene, record.id, { keepStopped });
        if (after.includes("abandoned")) {
          assert.strictEqual(restored.state, "needs_attention");
          yield* asWritten(scene);
          yield* ends(runner.recover(scene.admin, restored.id, "abandon"), "cancelled");
        } else {
          assert.strictEqual(restored.state, after === "it replaced nothing" ? "failed" : "done");
        }
        yield* expectValue(statesOf(later), ["exited", "exited"], "not before their turn");
        // Every dependency wait and restart delay runs out.
        yield* TestClock.adjust("10 minutes");
        yield* TestLifecycle.recorded;
        const [state, wanted] = runs ? ["running", "running"] : ["exited", "stopped"];
        yield* expectValue(statesOf(servers), Arr.replicate(state, 3));
        yield* expectValue(wantedOf(servers), Arr.replicate(wanted, 3));
      }),
  );

  it.effect("keeps its locks from the safety backup on, and other writes out until it ends", () =>
    onNode(function* (scene, backups, runner) {
      const writer = yield* server(scene, "paper", "game");
      const record = yield* takeBackup(scene);
      const uploading = yield* holdStep(scene, "store");
      const id = yield* backups.restore(scene.admin, record.id, { keepStopped: true });
      yield* uploading.reached;
      const held = TestAccess.select`SELECT resource_key FROM operation_lock ORDER BY resource_key`;
      yield* expectValue(held, [[unitLock(writer)], [volumeLock(scene.volume.id)]]);
      const engine = yield* FakeEngineControl;
      const creating = yield* engine.pauseNext("create container");
      yield* uploading.release;
      yield* Deferred.await(creating.reached);
      const writes = yield* VolumeWrites;
      const competing = yield* Effect.forkChild(
        writes.exclusive(scene.volume.id, Ref.get(scene.script.restores)),
        { startImmediately: true },
      );
      yield* Deferred.succeed(creating.release, undefined);
      yield* ends(runner.awaitOperation(id), "done");
      yield* expectValue(Fiber.join(competing), 1, "a write entered before the restore");
      yield* expectValue(held, []);
    }),
  );

  it.effect.each([
    { when: "after its safety backup", ends: "done", restores: 1, state: "exited" },
    { when: "as it is about to write", ends: "failed", restores: 0, state: "running" },
  ] as const)("never writes beside a server that came back $when", (row) =>
    onNode(function* (scene) {
      const writer = yield* server(scene, "paper", "game");
      const record = yield* takeBackup(scene);
      const engine = yield* Engine;
      const container = yield* TestLifecycle.containerOf(writer);
      const comesBack = Effect.orDie(engine.startContainer(container));
      const writes = yield* VolumeWrites;
      // The step has stopped every server, and waits for a direct write to end.
      const lateIn = Effect.fnUntraced(function* (run: Effect.Effect<void, StepError>) {
        const written = yield* Deferred.make<void>();
        const now = { startImmediately: true };
        yield* Effect.forkDetach(writes.exclusive(scene.volume.id, Deferred.await(written)), now);
        const running = yield* Effect.forkDetach(run, now);
        yield* settle;
        yield* comesBack;
        yield* Deferred.succeed(written, undefined);
        return yield* Fiber.join(running);
      });
      yield* aroundStep(scene, "replace", (run) =>
        row.ends === "done" ? Effect.andThen(comesBack, run) : lateIn(run),
      );
      const says = row.ends === "done" ? "" : "mounted the volume again";
      yield* ends(restore(scene, record.id), row.ends, says);
      yield* expectValue(Ref.get(scene.script.restores), row.restores);
      yield* expectValue(statesOf([writer]), [row.state]);
    }),
  );

  it.effect(
    "ends an abandoned restore whose scratch folder cannot be removed, its server back",
    () =>
      onNode(function* (scene, _backups, runner) {
        const host = yield* FakeHostControl;
        const writer = yield* server(scene, "paper", "game");
        const record = yield* takeBackup(scene);
        yield* aroundStep(scene, "replace", (run) =>
          Effect.andThen(host.failRemovals(scratchRootOf(scene.volumesDir), "EIO"), run),
        );
        const halfway = restore(scene, record.id, { keepStopped: false });
        const { id } = yield* ends(halfway, "needs_attention", "EIO");
        yield* ends(runner.recover(scene.admin, id, "abandon"), "cancelled");
        yield* expectValue(TestAccess.select`SELECT resource_key FROM operation_lock`, []);
        yield* TestLifecycle.recorded;
        yield* expectValue(statesOf([writer]), ["running"]);
      }),
  );

  it.effect("writes nothing if its safety backup went missing after its upload", () =>
    onNode(function* (scene) {
      const record = yield* takeBackup(scene);
      const commits = yield* CommitCoordinator;
      const lose = write`UPDATE backup SET state = 'missing' WHERE kind = 'safety'`.pipe(
        Effect.provideService(CommitCoordinator, commits),
        Effect.orDie,
      );
      yield* aroundStep(scene, "replace", (run) => Effect.andThen(lose, run));
      yield* ends(restore(scene, record.id), "failed", "safety backup");
      yield* expectValue(Ref.get(scene.script.restores), 0);
      yield* expectValue(
        TestAccess.select`SELECT interrupted_write, restore_safety_id FROM volume`,
        [[null, null]],
      );
    }),
  );

  it.effect("keeps the volume as it was before the first restore that changed files", () =>
    onNode(function* (scene, backups, runner) {
      const supervisor = yield* UnitReconciler;
      const volumes = yield* Volumes.Volumes;
      const game = yield* server(scene, "paper", "game");
      const record = yield* takeBackup(scene);
      const safeties = Effect.map(recordsOf(scene), (records) =>
        Arr.flatMap(records, ({ id, kind }) => (kind === "safety" ? [id] : [])),
      );
      const abandoned = Effect.gen(function* () {
        const halfway = yield* ends(restore(scene, record.id), "needs_attention");
        yield* runner.recover(scene.admin, halfway.id, "abandon");
        yield* backups.settle;
        return halfway;
      });
      yield* tell(scene, diskFull(true));
      const first = yield* abandoned;
      const [pristine] = yield* safeties;
      const before = yield* present(pristine);
      assert.include(first.error, before);
      const incomplete = { _tag: "Conflict", code: "volume_incomplete" };
      yield* refuses(backups.backup(scene.admin, scene.volume.id), incomplete);
      yield* refuses(supervisor.start(scene.admin, game), incomplete);
      yield* refuses(backups.delete(scene.admin, before), { code: "backup_in_use" });
      yield* Effect.replicateEffect(abandoned, Retention.SAFETY_BACKUPS_KEPT + 1);
      yield* expectValue(safeties, [before], "whatever the retries");

      // A person repairs the volume by hand and runs the server again: the next restore that
      // stops halfway keeps what that server wrote since.
      const { value } = yield* volumes.get(scene.admin, scene.volume.id);
      yield* volumes.acceptFiles(scene.admin, value.id, value.revision, supervisor.wake);
      yield* supervisor.start(scene.admin, game);
      yield* TestLifecycle.started(game);
      yield* abandoned;
      const [since] = yield* safeties;
      assert.notStrictEqual(since, before);
      yield* Effect.replicateEffect(abandoned, Retention.SAFETY_BACKUPS_KEPT);
      const kept = yield* safeties;
      assert.include(kept, since);

      // Once a restore succeeds, it is a safety backup like any other.
      yield* tell(scene, OK);
      yield* ends(restore(scene, record.id), "done");
      yield* backups.delete(scene.admin, yield* present(since));
    }),
  );

  it.effect("restores into another volume of the project only, needing no safety copy there", () =>
    onNode(function* (scene, backups, runner) {
      const source = yield* takeBackup(scene);
      const volumes = yield* Volumes.Volumes;
      const fresh = yield* addVolume(scene, "world-copy", { prepared: false });
      const unowned = yield* volumes.create(scene.admin, scene.project.id, {
        name: "unowned",
        capBytes: 64 * MiB,
      });
      const other = yield* Effect.flatMap(Projects, (projects) =>
        projects.create(scene.admin, scene.org, { name: "elsewhere" }),
      );
      const foreign = yield* volumes.create(scene.admin, other.id, {
        name: "world",
        capBytes: 64 * MiB,
        ownerUid: 1000,
        ownerGid: 1000,
      });
      for (const { id: volumeId } of [unowned, foreign]) {
        yield* refuses(backups.restore(scene.admin, source.id, { keepStopped: true, volumeId }), {
          _tag: "Conflict",
          code: "restore_refused",
        });
      }
      const incomplete = Effect.map(
        volumes.get(scene.admin, fresh),
        ({ value }) => value.incomplete,
      );
      const expectIncomplete = (expected: Readonly<Record<string, unknown>>) =>
        Effect.map(incomplete, (found) => assert.deepInclude(found, expected));
      // It stops halfway: nothing was there to keep, and the volume says it is incomplete.
      yield* tell(scene, diskFull(true));
      const halfway = yield* ends(restore(scene, source.id, { into: fresh }), "needs_attention");
      assert.notInclude(halfway.error, "Safety backup");
      yield* expectIncomplete({ operation: halfway.id, held: true, safety: null });
      yield* runner.recover(scene.admin, halfway.id, "abandon");
      yield* expectIncomplete({ operation: halfway.id, held: false });
      yield* tell(scene, OK);
      yield* ends(restore(scene, source.id, { into: fresh }), "done");
      yield* expectValue(incomplete, undefined);
      yield* expectValue(backupRows, [["manual", "done", 1]]);
      const [worker] = yield* workersOf("restore");
      const mounted = Arr.findFirst(worker?.mounts ?? [], ({ target }) => target === "/v");
      const [own] = yield* workersOf("backup");
      const copied = Arr.findFirst(own?.mounts ?? [], ({ target }) => target === "/v");
      assert.notStrictEqual(
        Option.getOrThrow(mounted).source,
        Option.getOrThrow(copied).source,
        "the source volume is not touched",
      );
    }),
  );

  it.effect.each([
    { found: "in another quota project", projectId: 0, inherit: true, uid: 1000 },
    { found: "in one new files do not inherit", projectId: null, inherit: false, uid: 1000 },
    { found: "owned by somebody else", projectId: null, inherit: true, uid: 1234 },
  ])(
    "keeps a restored volume marked as incomplete while its directory is $found",
    ({ projectId, inherit, uid }) =>
      onNode(function* (scene, _backups, runner) {
        const host = yield* FakeHostControl;
        const real = yield* Host;
        const { directory, quotaProjectId } = yield* present(scene.volume.allocation ?? undefined);
        const own = { projectId: yield* present(quotaProjectId ?? undefined), inherit: true };
        const directoryOf = (owner: number) =>
          Effect.orDie(
            real.ensureVolumeDir(directory, {
              uid: hostUid(owner),
              gid: hostGid(1000),
              mode: FileMode.of({ owner: { r: true, w: true, x: true } }),
            }),
          );
        const record = yield* takeBackup(scene);
        yield* Ref.set(
          scene.script.duringRestore,
          Effect.andThen(
            directoryOf(uid),
            host.setProjectOf(directory, { projectId: projectId ?? own.projectId, inherit }),
          ),
        );
        const halfway = yield* ends(restore(scene, record.id), "needs_attention", "directory");
        const marked = TestAccess.select`SELECT interrupted_write IS NOT NULL FROM volume`;
        yield* expectValue(marked, [[1]]);

        yield* Ref.set(scene.script.duringRestore, Effect.void);
        yield* directoryOf(1000);
        yield* host.setProjectOf(directory, own);
        yield* runner.recover(scene.admin, halfway.id, "retry");
        yield* ends(runner.awaitOperation(halfway.id), "done");
        yield* expectValue(marked, [[0]]);
      }),
  );

  it.effect("refuses an archive too large for the volume, and a server it cannot stop", () =>
    onNode(function* (scene, backups) {
      const reader = yield* server(scene, "viewer", "app", { readOnly: true });
      const servers = [yield* server(scene, "paper", "game"), reader];
      const record = yield* takeBackup(scene);
      yield* write`UPDATE backup SET size_bytes = ${80 * MiB}`;
      const large = yield* Effect.flip(
        backups.restore(scene.admin, record.id, { keepStopped: false }),
      );
      assert.include(large.message, "Raise its cap first.");
      yield* write`UPDATE backup SET size_bytes = ${record.sizeBytes}`;
      yield* TestStore.write(VolumeMounts.detachMount(reader, scene.volume.id));
      yield* ends(
        restore(scene, record.id, { keepStopped: false }),
        "failed",
        "viewer still reads this volume",
      );
      yield* expectValue(Ref.get(scene.script.restores), 0);
      yield* expectValue(statesOf(servers), ["running", "running"]);
    }),
  );

  it.effect("keeps a refused restore's archive while an abandon cannot stop its worker", () =>
    onNode(function* (scene, backups, runner) {
      const control = yield* FakeEngineControl;
      const host = yield* Host;
      const record = yield* takeBackup(scene);
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      yield* Ref.set(scene.script.aroundCleanup, (context, cleanup) =>
        Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.andThen(cleanup(context)),
        ),
      );
      yield* tell(scene, failed());
      const id = yield* backups.restore(scene.admin, record.id, { keepStopped: true });
      yield* Deferred.await(entered);
      yield* control.disconnect;
      const abandoning = yield* Effect.forkChild(runner.recover(scene.admin, id, "abandon"));
      yield* TestAccess.select`
        SELECT 1 FROM history_entry WHERE operation_id = ${id} AND verb = 'operation.recovered'
      `.pipe(
        Effect.tap(() => Effect.yieldNow),
        Effect.repeat({ until: (found) => found.length > 0, times: 200 }),
      );
      yield* Deferred.succeed(release, undefined);
      yield* ends(Fiber.join(abandoning), "needs_attention", "abandon could not stop worker");
      const scratch = `${scratchRootOf(scene.volumesDir)}/${id}`;
      const fetched = yield* host.statPath(scratch, "restore.archive");
      assert.isTrue(Option.isSome(fetched));
      yield* control.reconnect;
      yield* ends(runner.recover(scene.admin, id, "abandon"), "cancelled");
      yield* nothingHeld(scene);
    }),
  );

  it.effect("hands its worker the archive read-only, the volume's room and what to leave out", () =>
    onNode(function* (scene) {
      const record = yield* takeBackup(scene);
      yield* ends(restore(scene, record.id), "done");
      const { uid = 0, gid = 0 } = scene.volume.owner ?? {};
      yield* expectValue(Ref.get(scene.script.staged), [
        { uid: HOST_ROOT_UID, gid: HOST_ROOT_GID, mode: 0o711 },
        { uid: hostUid(uid), gid: hostGid(gid), mode: 0o400 },
      ]);
      const [worker] = yield* workersOf("restore");
      assert.include(worker?.user, { uid, gid });
      assert.deepStrictEqual(
        Arr.map(worker?.mounts ?? [], ({ target, readOnly }) => [target, readOnly]),
        [
          ["/v", false],
          ["/in", true],
        ],
      );
      yield* expectValue(Ref.get(scene.script.restoreJobs), [
        {
          archive: "/in/restore.archive",
          source: "backup",
          exclude: [],
          room: {
            blockBytes: 4096,
            bytes: 64 * MiB - 4096,
            inodes: ProjectQuota.inodeCapOf(64 * MiB) - 1,
          },
          sha256: record.sha256,
          shared: null,
          volume: "/v",
        },
      ]);
    }),
  );

  it.effect("copies and restores a shared volume as root, with its owners and share group", () =>
    onNode(function* (scene) {
      const shared = yield* addVolume(scene, "shared-world", { shareGroupGid: 2000 });
      yield* ends(backUp(scene, "manual", shared), "done");
      const { id } = yield* firstRecord(scene);
      yield* ends(restore(scene, id), "done");
      const [worker] = yield* workersOf("restore");
      assert.deepInclude(worker, {
        user: { uid: 0, gid: 0 },
        capabilities: ["CHOWN", "DAC_OVERRIDE"],
      });
      const [job] = yield* Ref.get(scene.script.restoreJobs);
      assert.deepInclude(job, { shared: { ownerUid: 1000, shareGid: 2000 } });
      const copies = yield* workersOf("backup");
      assert.lengthOf(copies, 2);
      for (const { user, capabilities, mounts } of copies) {
        assert.deepStrictEqual(user, { uid: 0, gid: 0 });
        assert.deepStrictEqual(capabilities, ["DAC_READ_SEARCH"]);
        const volume = Arr.findFirst(mounts, ({ target }) => target === "/v");
        assert.isTrue(Option.getOrThrow(volume).readOnly);
      }
    }),
  );

  it.effect.each([
    { include: false, backedUpWithout: ["eula.txt", "gone.txt"] },
    { include: true, backedUpWithout: ["gone.txt"] },
  ])(
    "leaves managed files out of backups unless told to keep them ($include), and of any restore",
    ({ include, backedUpWithout }) =>
      onNode(function* (scene) {
        const unit = yield* server(scene, "paper", "game");
        yield* managedEula(unit);
        // A path nothing manages any more, until alloco unlinks it: a leftover, never backed up.
        yield* write`
          INSERT INTO file_redaction (unit_id, volume_id, rel_path, redacted_content, created_at)
          VALUES (${unit}, ${scene.volume.id}, 'gone.txt', '', 0)
        `;
        yield* includeManagedFiles(scene, include);
        yield* ends(backUp(scene, "scheduled"), "done");
        const manual = yield* takeBackup(scene);
        yield* ends(restore(scene, manual.id), "done");
        const excluded = (job: "backup" | "restore") =>
          Effect.map(
            leftOutBy(job),
            Arr.map(({ exclude }) => exclude),
          );
        yield* expectValue(excluded("backup"), Arr.replicate(backedUpWithout, 3));
        yield* expectValue(excluded("restore"), [["eula.txt", "gone.txt"]]);
        // Recorded when copied: turning it around changes no backup taken.
        yield* includeManagedFiles(scene, !include);
        const records = yield* recordsOf(scene);
        assert.deepStrictEqual(
          Arr.map(records, (record) => record.includesManagedFiles),
          [include, include, include],
        );
      }),
  );

  it.effect.each([
    { mounted: "by an app", volumes: undefined, leftOut: [] },
    { mounted: "first by a recipe", volumes: ["/data", "/opt"], leftOut: [".alloco"] },
    { mounted: "second by a recipe", volumes: ["/opt", "/data"], leftOut: [] },
  ])("leaves out a root .alloco only where a recipe installs ($mounted)", ({ volumes, leftOut }) =>
    onNode(function* (scene) {
      if (volumes === undefined) {
        yield* server(scene, "web", "app");
      } else {
        const recipeRevision = yield* TestLifecycle.recipeRevision(`
slug: installing
name: Installing
runtime:
  image: ${IMAGE}
  user: { uid: 1000, gid: 1000 }
  cmd: [java, -jar, paper.jar]
  workingDir: /data
volumes:
  - { name: first, target: ${volumes[0]} }
  - { name: second, target: ${volumes[1]} }
install:
  - name: Download
    shell: { script: "echo installing" }
`);
        yield* server(scene, "paper", "game", { recipeRevision });
      }
      yield* takeBackup(scene);
      const [backup] = yield* leftOutBy("backup");
      assert.deepStrictEqual(backup?.leaveOut, leftOut);
    }),
  );

  it.effect.each([
    { submitted: "manual", change: "mount" },
    { submitted: "scheduled", change: "mount" },
    { submitted: "restore", change: "mount" },
    { submitted: "manual", change: "policy" },
    { submitted: "scheduled", change: "policy" },
    { submitted: "scheduled", change: "no policy" },
  ] as const)(
    "refuses a $submitted planned before a change that commits first ($change)",
    ({ submitted, change }) =>
      onNode(function* (scene) {
        const source = yield* takeBackup(scene);
        const units = yield* Units;
        const late = yield* units.create(scene.admin, scene.project.id, {
          name: "late",
          kind: "game",
          limits: { cpuMillis: 500, memoryMiB: 512, pidsLimit: 256 },
        });
        yield* retainOne(scene);
        const attach = VolumeMounts.attachMount({
          unitId: late.id,
          volumeId: scene.volume.id,
          target: "/data",
          readOnly: true,
          user: { uid: 1000, gid: 1000 },
          shareGroupGid: null,
        });
        const statement = (strings: TemplateStringsArray) =>
          Effect.asVoid(Effect.orDie(WriteSql.use((sql) => sql(strings))));
        const changed = {
          mount: Effect.asVoid(Effect.orDie(attach)),
          policy: statement`UPDATE backup_policy SET revision = revision + 1`,
          "no policy": statement`UPDATE volume SET backup_policy_id = NULL`,
        }[change];
        const holding = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const held = Effect.andThen(Deferred.succeed(holding, undefined), Deferred.await(release));
        const operations = TestAccess.select`SELECT count(*) FROM operation`;
        const before = yield* operations;
        const committing = yield* Effect.forkChild(TestStore.write(Effect.andThen(held, changed)));
        yield* Deferred.await(holding);
        const submission = {
          restore: () => restore(scene, source.id),
          scheduled: () => backUp(scene, "scheduled"),
          manual: () => backUp(scene),
        }[submitted];
        const submitting = yield* Effect.forkChild(submission());
        yield* Effect.replicateEffect(Effect.yieldNow, 200);
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(committing);
        yield* refuses(Fiber.join(submitting), { _tag: "Conflict", code: "volume_changed" });
        yield* expectValue(operations, before);
      }),
  );
});
