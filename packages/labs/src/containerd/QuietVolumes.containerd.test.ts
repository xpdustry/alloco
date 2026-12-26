/**
 * Quiet and present volumes against the live engine, which runs any container anyone starts over a
 * volume's directory. alloco never starts a server or a worker on a lost volume, never backs up or
 * restores beside a container it does not own.
 */
import type { Ids } from "@alloco/contract";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import { Backups } from "@alloco/server/backups/BackupService.ts";
import { OperationRunner } from "@alloco/server/ops/OperationRunner.ts";
import { ReadDb } from "@alloco/server/store/ReadDb.ts";
import { ReadSql } from "@alloco/server/store/ReadSql.ts";
import { NodeProbe } from "@alloco/server/system/NodeProbe.ts";
import { EngineWatcher } from "@alloco/server/units/EngineWatcher.ts";
import * as TestLifecycle from "@alloco/server/units/TestLifecycle.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { unitNamed, volumeIn } from "#TestNode.ts";

import * as Lab from "./Lab.ts";

const echo = Effect.gen(function* () {
  const scene = yield* Lab.setUp("/data/eula.txt");
  const unit = yield* Lab.created(scene, Lab.echoGame(scene));
  const allocation = yield* Lab.allocationOf(scene);
  return { scene, unit, directory: allocation.directory };
});

/** Submits an operation and waits for it to end, however it ends. */
const ran = <E, R>(
  submit: Effect.Effect<Ids.OperationId | { readonly operationId: Ids.OperationId }, E, R>,
) =>
  Effect.flatMap(submit, (submitted) =>
    Effect.flatMap(OperationRunner, (operationRunner) =>
      operationRunner.awaitOperation(
        typeof submitted === "string" ? submitted : submitted.operationId,
      ),
    ),
  );

class NotYet extends Schema.TaggedError<NotYet>()("NotYet", { detail: Schema.String }) {}

/** The unit's state and cause, and every History verb it has, as SQLite holds them. */
const recordOf = (unitId: Ids.UnitId) =>
  Effect.flatMap(ReadDb, (readDb) =>
    readDb.read(
      ReadSql.use((sql) =>
        Effect.all(
          {
            state: sql`SELECT observed_state, observed_cause FROM unit WHERE id = ${unitId}`.values,
            verbs: sql`SELECT verb FROM history_entry WHERE unit_id = ${unitId} ORDER BY at, rowid`
              .values,
          },
          { concurrency: 1 },
        ),
      ),
    ),
  );

const listed = (scene: Lab.Scene) =>
  Effect.flatMap(Backups, (backups) => backups.list(scene.admin, scene.project.id));

layer(Lab.platform, { excludeTestServices: true })("Lab: quiet and present volumes", (it) => {
  it.effect("backs up and restores beside an unreadable shim on another volume", () =>
    Lab.live(() =>
      Effect.gen(function* () {
        const { scene } = yield* echo;
        const volume = yield* volumeIn(scene, scene.project.id, "other", scene.worker);
        const other = yield* Lab.created(scene, {
          ...Lab.echoGame({ ...scene, volume }),
          name: "other",
        });
        const engine = yield* Engine;
        const id = yield* Lab.serverOf(other.id);
        const { state } = yield* engine.inspectContainer(id);
        const shim = yield* Lab.host("ps", ["-o", "ppid=", "-p", String(state.pid)]);
        const command = yield* Lab.host("ps", ["-o", "args=", "-p", shim]);
        assert.include(command, "containerd-shim");
        yield* Effect.acquireUseRelease(
          Lab.host("kill", ["-STOP", shim]),
          () =>
            Effect.gen(function* () {
              const report = yield* (yield* NodeProbe).runSystem;
              assert.isTrue(
                report.checks.some(
                  (check) => check.id === "stray-servers" && check.status === "pass",
                ),
              );
              const backups = yield* Backups;
              const saved = yield* ran(backups.backup(scene.admin, scene.volume.id));
              assert.strictEqual(saved.state, "done", saved.error ?? "");
              const [backup] = (yield* listed(scene)).value;
              assert.isDefined(backup);
              const restored = yield* ran(
                backups.restore(scene.admin, backup.id, { keepStopped: false }),
              );
              assert.strictEqual(restored.state, "done", restored.error ?? "");
            }),
          () => Lab.host("kill", ["-CONT", shim]).pipe(Effect.orDie),
        );
      }),
    ),
  );

  it.effect(
    "refuses a volume a hand-made container mounts, then one whose directory someone moved",
    () =>
      Lab.live(() =>
        Effect.gen(function* () {
          const { scene, unit, directory } = yield* echo;
          const backups = yield* Backups;
          const good = yield* ran(backups.backup(scene.admin, scene.volume.id));
          assert.strictEqual(good.state, "done", good.error ?? "");
          const [backup] = (yield* listed(scene)).value;
          assert.isDefined(backup);
          if (backup === undefined) return;

          // A hand-made container mounts the volume: nothing is backed up, restored or stopped.
          const handmade = `handmade-${scene.volume.id}`;
          yield* Lab.byHand(
            {
              name: handmade,
              image: Lab.TOOLS_TAG,
              mounts: [{ source: directory, target: "/data" }],
            },
            ["sleep", "600"],
          );
          const blocked = yield* ran(backups.backup(scene.admin, scene.volume.id));
          assert.strictEqual(blocked.state, "failed");
          assert.include(blocked.error ?? "", `handmade-${scene.volume.id}`);
          const refused = yield* ran(
            backups.restore(scene.admin, backup.id, { keepStopped: false }),
          );
          assert.strictEqual(refused.state, "failed");
          assert.include(refused.error ?? "", `handmade-${scene.volume.id}`);
          const stillRunning = yield* Lab.runs(handmade);
          assert.isTrue(stillRunning, "alloco never stops what it does not own");
          const game = yield* Effect.flatMap(unitNamed(scene, "echo"), Effect.fromOption);
          assert.strictEqual(game.observedState, "running", "the game was not stopped");
          yield* Lab.removeByHand(handmade);
          const restoredBeside = yield* ran(
            backups.restore(scene.admin, backup.id, { keepStopped: false }),
          );
          assert.strictEqual(restoredBeside.state, "done", restoredBeside.error ?? "");
          const back = yield* Effect.flatMap(unitNamed(scene, "echo"), Effect.fromOption);
          assert.strictEqual(back.observedState, "running");
          assert.strictEqual(back.id, unit.id);

          yield* TestLifecycle.stopNow(scene.admin, unit.id);
          yield* Lab.host("mv", [directory, `${directory}.moved`]);
          const started = yield* Effect.flip(TestLifecycle.startNow(unit.id));
          assert.include(started.message, `alloco volume accept-directory ${scene.volume.id}`);
          const backedUp = yield* ran(backups.backup(scene.admin, scene.volume.id));
          assert.strictEqual(backedUp.state, "failed");
          assert.include(backedUp.error ?? "", "Nothing was deleted");
          const scheduled = yield* ran(backups.scheduled(scene.volume.id));
          assert.strictEqual(scheduled.state, "failed");
          const restored = yield* ran(
            backups.restore(scene.admin, backup.id, { keepStopped: false }),
          );
          assert.strictEqual(restored.state, "failed");
          const fs = yield* FileSystem.FileSystem;
          const again = yield* fs.exists(directory);
          assert.isFalse(again, "alloco made the lost volume again");
          const report = yield* (yield* NodeProbe).runSystem;
          const lost = Arr.findFirst(report.checks, (check) => check.id === "lost-volumes");
          assert.isTrue(Option.isSome(lost));
          if (Option.isSome(lost)) {
            assert.strictEqual(lost.value.status, "degraded");
            assert.include(lost.value.found, scene.volume.name);
          }

          // A directory made for the files to go back to is not the volume, even to a new recovery.
          const host = yield* Host;
          const engineBack = Effect.flatMap(EngineWatcher, (watcher) => watcher.onEngineBack);
          yield* Lab.host("mkdir", [directory]);
          yield* Effect.flip(TestLifecycle.startNow(unit.id));
          yield* engineBack;
          const empty = yield* Effect.flip(TestLifecycle.startNow(unit.id));
          assert.include(empty.message, "Nothing was deleted");
          yield* Lab.host("rmdir", [directory]);
          yield* Lab.host("mv", [`${directory}.moved`, directory]);
          yield* TestLifecycle.startNow(unit.id);
          yield* TestLifecycle.stopNow(scene.admin, unit.id);

          // Its files on another disk: only a person can say that they are the volume.
          const { projectId } = yield* host.getVolumeProject(directory);
          yield* Lab.host("mv", [directory, `${directory}.old`]);
          yield* Lab.host("cp", ["-a", `${directory}.old`, directory]);
          // `cp` leaves the quota project behind. This is the repair that Node Health names.
          yield* Lab.host("chattr", ["-R", "-p", String(projectId), directory]);
          yield* Lab.host("find", [directory, "-type", "d", "-exec", "chattr", "+P", "{}", "+"]);
          yield* engineBack;
          yield* Effect.flip(TestLifecycle.startNow(unit.id));
          const watcher = yield* EngineWatcher;
          const shown = yield* watcher.directoryOf(scene.volume.id);
          assert.deepInclude(shown, { directory, state: "refused" });
          assert.isAbove(shown.files, 0);
          yield* host.setVolumeQuota(`${directory}.old`, { projectId, bytesCap: 0, inodesCap: 0 });
          yield* watcher.acceptDirectory(scene.volume.id, shown.identity);
          const { bytesCap } = yield* host.getVolumeQuotaUsage(directory, projectId);
          assert.isAbove(bytesCap, 0, "its disk limit is applied before its server starts");
          yield* TestLifecycle.startNow(unit.id);
          yield* TestLifecycle.stopNow(scene.admin, unit.id);
          yield* Lab.host("mv", [directory, `${directory}.new`]);
          yield* Lab.host("mv", [`${directory}.old`, directory]);
          yield* engineBack;
          yield* Effect.flip(TestLifecycle.startNow(unit.id));
          yield* Lab.host("mv", [directory, `${directory}.old`]);
          yield* Lab.host("mv", [`${directory}.new`, directory]);
          yield* TestLifecycle.startNow(unit.id);
          yield* Lab.noLockOrderViolations;
        }),
      ),
  );

  it.effect(
    "keeps a server on its empty volume when the first version that checks takes over",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const persisted = {
          root: yield* Lab.scratch("node-"),
          store: yield* Lab.scratch("store-"),
        };
        yield* fs.chmod(persisted.store, 0o700);
        const running = (unitId: Ids.UnitId, after?: number | null) =>
          Lab.eventually(
            Effect.gen(function* () {
              const id = yield* Lab.serverOf(unitId);
              const { state } = yield* Effect.flatMap(Engine, (engine) =>
                engine.inspectContainer(id),
              );
              const { state: recorded } = yield* recordOf(unitId);
              if (!state.running || state.pid === after || recorded[0]?.[0] !== "running") {
                return yield* NotYet.make({ detail: String(recorded[0]) });
              }
              return { id, pid: state.pid };
            }),
          );
        const before = yield* Lab.live(
          () =>
            Effect.gen(function* () {
              const { scene, unit, directory } = yield* echo;
              const server = yield* running(unit.id);
              return { scene, unitId: unit.id, directory, server };
            }),
          { ...persisted, keep: true },
        );
        yield* Lab.host("find", [before.directory, "-mindepth", "1", "-delete"]);
        const records = `${persisted.root}/engine/volumes`;
        const names = yield* fs.readDirectory(records);
        const name = names.find((each) => each.endsWith(before.scene.volume.id));
        const path = `${records}/${name}/volume.json`;
        const recorded = yield* fs.readFileString(path);
        const older = recorded.replace(/,"root":\{[^}]*\}/u, "");
        assert.notStrictEqual(older, recorded, "the versions before wrote no identity");
        yield* fs.writeFileString(path, older);
        const readRoot = Effect.map(fs.readFileString(path), (json) => json.includes('"root":{'));
        yield* Lab.live(
          () =>
            Effect.gen(function* () {
              const kept = yield* running(before.unitId);
              assert.deepStrictEqual(kept, before.server, "the update left it alone");
              // From here on, a reboot finds which directory it is.
              yield* Lab.eventually(
                Effect.filterOrFail(readRoot, Boolean, () => NotYet.make({ detail: "no record" })),
                { within: "20 seconds" },
              );
              yield* TestLifecycle.stopNow(before.scene.admin, before.unitId);
              yield* Lab.host("find", [before.directory, "-mindepth", "1", "-delete"]);
              yield* TestLifecycle.startNow(before.unitId);
              const restarted = yield* running(before.unitId, kept.pid);
              yield* Lab.host("find", [before.directory, "-mindepth", "1", "-delete"]);
              yield* Lab.host("ctr", ["-n", "alloco", "tasks", "kill", "-s", "KILL", restarted.id]);
              yield* running(before.unitId, restarted.pid);
              yield* Lab.noLockOrderViolations;
            }),
          persisted,
        );
      }),
  );

  it.effect(
    "starts a server again once its volume is recorded on an engine that lost its records",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const persisted = {
          root: yield* Lab.scratch("node-"),
          store: yield* Lab.scratch("store-"),
        };
        yield* fs.chmod(persisted.store, 0o700);
        const before = yield* Lab.live(
          () =>
            Effect.gen(function* () {
              const { scene, unit, directory } = yield* echo;
              yield* Lab.eventually(
                Effect.flatMap(unitNamed(scene, "echo"), (found) =>
                  Option.exists(found, (each) => each.observedState === "running")
                    ? Effect.void
                    : NotYet.make({ detail: "not running yet" }),
                ),
              );
              const container = yield* Lab.serverOf(unit.id);
              return { unitId: unit.id, container, directory };
            }),
          { ...persisted, keep: true },
        );
        // A move to a new engine: the files stay, the engine's container and volume records go.
        yield* Lab.removeByHand(before.container);
        yield* fs.remove(`${persisted.root}/engine/volumes`, { recursive: true });
        yield* fs.writeFileString(`${before.directory}/kept.txt`, "kept");
        yield* Lab.live(
          () =>
            Effect.gen(function* () {
              yield* Lab.eventually(
                Effect.flatMap(recordOf(before.unitId), ({ state }) =>
                  state[0]?.[0] === "running"
                    ? Effect.void
                    : NotYet.make({ detail: String(state[0]) }),
                ),
              );
              const { verbs } = yield* recordOf(before.unitId);
              assert.notDeepInclude(verbs, ["unit.start.failed"], "no start failed meanwhile");
              const kept = yield* fs.readFileString(`${before.directory}/kept.txt`);
              assert.strictEqual(kept, "kept", "the server runs on the files it had");
              const report = yield* (yield* NodeProbe).runSystem;
              const lost = Arr.findFirst(report.checks, (check) => check.id === "lost-volumes");
              assert.strictEqual(Option.getOrUndefined(lost)?.status, "pass");
              yield* Lab.noLockOrderViolations;
            }),
          persisted,
        );
      }),
  );
});
