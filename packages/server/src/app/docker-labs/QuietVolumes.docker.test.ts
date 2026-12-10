/**
 * Quiet and present volumes against the live engine: Docker makes a missing named volume again,
 * empty, for any create that names it, and runs any container anyone starts over a volume. alloco
 * never starts a server or a worker on a lost engine volume, never backs up or restores beside a
 * container it does not own.
 */
import type { Ids } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

import { Engine } from "#engine/Engine.ts";
import { Label } from "#engine/Labels.ts";
import { Backups } from "#lifecycle/Backups.ts";
import { NodeProbe } from "#lifecycle/NodeProbe.ts";
import * as TestLifecycle from "#lifecycle/TestLifecycle.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import * as TestStore from "#store/TestStore.ts";

import { unitNamed } from "../TestNode.ts";
import * as Lab from "./Lab.ts";

const echo = Effect.gen(function* () {
  const scene = yield* Lab.setUp("/data/eula.txt");
  const unit = yield* Lab.created(scene, Lab.echoGame(scene));
  const allocation = yield* Lab.allocationOf(scene);
  const engineVolume = allocation.preparation.engineVolume;
  if (engineVolume === undefined) return yield* Effect.die("the volume has no engine volume");
  return { scene, unit, engineVolume, directory: allocation.directory };
});

/** The unit's server container on the engine now, if any. */
const serverOf = Effect.fn("serverOf")(function* (unit: Ids.UnitId) {
  const engine = yield* Engine;
  const [server] = yield* engine.listContainers({ [Label.unit]: unit, [Label.kind]: "server" });
  return Option.fromNullishOr(server);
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

const listed = (scene: Lab.Scene) =>
  Effect.flatMap(Backups, (backups) => backups.list(scene.admin, scene.project.id));

layer(TestStore.platform, { excludeTestServices: true })("Lab: quiet and present volumes", (it) => {
  it.effect("refuses a volume a hand-made container mounts, then one someone removed", () =>
    Lab.live(() =>
      Effect.gen(function* () {
        const { scene, unit, engineVolume, directory } = yield* echo;
        const backups = yield* Backups;
        const good = yield* ran(backups.backup(scene.admin, scene.volume.id));
        assert.strictEqual(good.state, "done", good.error ?? "");
        const [backup] = (yield* listed(scene)).value;
        assert.isDefined(backup);
        if (backup === undefined) return;

        // A hand-made container mounts the volume: nothing is backed up, restored or stopped.
        const handmade = yield* Lab.docker([
          "run",
          "--detach",
          "--name",
          `handmade-${scene.volume.id}`,
          "--network",
          "none",
          "-v",
          `${engineVolume}:/data`,
          scene.tools,
          "sleep",
          "600",
        ]);
        yield* Effect.addFinalizer(() => Effect.ignore(Lab.docker(["rm", "--force", handmade])));
        const blocked = yield* ran(backups.backup(scene.admin, scene.volume.id));
        assert.strictEqual(blocked.state, "failed");
        assert.include(blocked.error ?? "", `handmade-${scene.volume.id}`);
        const refused = yield* ran(backups.restore(scene.admin, backup.id, { keepStopped: false }));
        assert.strictEqual(refused.state, "failed");
        assert.include(refused.error ?? "", `handmade-${scene.volume.id}`);
        const stillRunning = yield* Lab.inspect(handmade);
        assert.isTrue(stillRunning.State.Running, "alloco never stops what it does not own");
        const game = yield* Effect.flatMap(unitNamed(scene, "echo"), Effect.fromOption);
        assert.strictEqual(game.observedState, "running", "the game was not stopped");
        yield* Lab.docker(["rm", "--force", handmade]);
        const restoredBeside = yield* ran(
          backups.restore(scene.admin, backup.id, { keepStopped: false }),
        );
        assert.strictEqual(restoredBeside.state, "done", restoredBeside.error ?? "");
        const back = yield* Effect.flatMap(unitNamed(scene, "echo"), Effect.fromOption);
        assert.strictEqual(back.observedState, "running");
        assert.strictEqual(back.id, unit.id);

        // Docker refuses to remove a volume a container references: a person removes both.
        yield* TestLifecycle.stopNow(unit.id, "Stopped by the lab.");
        const server = yield* serverOf(unit.id);
        if (Option.isSome(server)) yield* Lab.docker(["rm", server.value.id]);
        yield* Lab.docker(["volume", "rm", engineVolume]);
        const started = yield* Effect.flip(TestLifecycle.startNow(unit.id));
        assert.include(started.message, "is lost; it is never recreated empty");
        const backedUp = yield* ran(backups.backup(scene.admin, scene.volume.id));
        assert.strictEqual(backedUp.state, "failed");
        assert.include(backedUp.error ?? "", "is lost; it is never recreated empty");
        const scheduled = yield* ran(backups.scheduled(scene.volume.id));
        assert.strictEqual(scheduled.state, "failed");
        const restored = yield* ran(
          backups.restore(scene.admin, backup.id, { keepStopped: false }),
        );
        assert.strictEqual(restored.state, "failed");
        const again = yield* Lab.dockerRun(["volume", "inspect", engineVolume]);
        assert.notStrictEqual(again.code, 0, "Docker made the lost volume again");
        const fs = yield* FileSystem.FileSystem;
        const kept = yield* fs.exists(`${directory}/installed.txt`);
        assert.isTrue(kept, "the data stays on disk");
        const report = yield* (yield* NodeProbe).runSystem;
        const lost = Arr.findFirst(report.checks, (check) => check.id === "lost-volumes");
        assert.isTrue(Option.isSome(lost));
        if (Option.isSome(lost)) {
          assert.strictEqual(lost.value.status, "degraded");
          assert.include(lost.value.found, scene.volume.id);
        }
        yield* Lab.noLockOrderViolations;
      }),
    ),
  );
});
