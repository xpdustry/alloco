import * as NodeChildProcess from "node:child_process";

import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import { Backups } from "@alloco/server/backups/BackupService.ts";
import { OperationRunner } from "@alloco/server/ops/OperationRunner.ts";
import { Files } from "@alloco/server/storage/UnitFilesService.ts";
import { ReadDb } from "@alloco/server/store/ReadDb.ts";
import { ReadSql } from "@alloco/server/store/ReadSql.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import * as Lab from "./Lab.ts";

const MiB = 1024 * 1024;
const encode = (text: string) => new TextEncoder().encode(text);

/**
 * A node whose volumes, their scratch and upload staging share one small filesystem, as they
 * share the disk in production: 320 MiB, of which the node keeps 256 MiB from every admission.
 * the engine, SQLite and local backups stay on disk.
 */
const onSharedDisk = <A, E, R>(test: (dirs: Lab.NodeDirs) => Effect.Effect<A, E, R>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* Lab.scratch("node-");
      const volumes = `${root}/volumes`;
      yield* fs.makeDirectory(volumes, { recursive: true });
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          NodeChildProcess.execFileSync("mount", [
            "-t",
            "tmpfs",
            "-o",
            "size=320m,mode=0711",
            "alloco-storage-qa",
            volumes,
          ]),
        ),
        () => Effect.sync(() => NodeChildProcess.execFileSync("umount", ["--lazy", volumes])),
      );
      return yield* Lab.live(test, { root, store: yield* TestStore.dataDir });
    }),
  );

/** Every server running and none paused, no helper left, no lock held. */
const unharmed = Effect.gen(function* () {
  const engine = yield* Engine;
  const servers = yield* engine.listContainers({ [Label.kind]: "server" });
  assert.lengthOf(servers, 2);
  for (const server of servers) {
    const inspected = yield* engine.inspectContainer(server.id);
    assert.isTrue(inspected.state.running);
    assert.isFalse(inspected.state.paused);
  }
  const helpers = yield* engine.listContainers({ [Label.kind]: "helper" });
  assert.deepStrictEqual(helpers, []);
  const readDb = yield* ReadDb;
  const locks = yield* readDb.read(
    ReadSql.use((sql) => sql`SELECT resource_key FROM operation_lock`.values),
  );
  assert.deepStrictEqual(locks, []);
});

/** The server is not running yet. */
class NotRunning extends Schema.TaggedError<NotRunning>()("NotRunning", {
  state: Schema.NullOr(Schema.String),
}) {}

layer(Lab.platform, { excludeTestServices: true })("Storage failure qualification", (it) => {
  it.effect("never lets a backup take the disk the volumes share from their servers", () =>
    onSharedDisk((dirs) =>
      Effect.gen(function* () {
        const scene = yield* Lab.setUp("/etc/eula.txt");
        const unit = yield* Lab.created(scene, Lab.echoGame(scene));
        const image = yield* Lab.alpineRuntime;
        yield* Lab.created(scene, {
          name: "web",
          kind: "app",
          process: {
            image,
            user: { uid: 1000, gid: 1000 },
            cmd: ["sleep", "3600"],
          },
          mounts: [{ volumeId: scene.volume.id, target: "/data" }],
          start: true,
        });
        const { directory } = yield* Lab.allocationOf(scene);
        const fs = yield* FileSystem.FileSystem;
        const world = `${directory}/world with spaces.bin`;
        yield* fs.writeFile(world, new Uint8Array(40 * MiB).fill(7));
        yield* fs.chown(world, 1000, 1000);
        const scratch = `${dirs.root}/volumes/.scratch`;
        const backups = yield* Backups;
        const operationRunner = yield* OperationRunner;
        const files = yield* Files;

        // 40 MiB to copy, about 20 MiB beyond the reserve: refused before anything stops.
        const refused = yield* Effect.flip(backups.backup(scene.admin, scene.volume.id));
        assert.include(refused, { _tag: "Conflict", code: "node_disk_full" });
        assert.include(refused.message, "Not enough disk space for this backup: it needs 40");
        yield* unharmed;
        const scratched = yield* fs.exists(scratch);
        const left = scratched ? yield* fs.readDirectory(scratch) : [];
        assert.deepStrictEqual(left, []);

        // A sparse file takes a few blocks but archives whole: counted at its full size, it is
        // refused before anything stops.
        yield* fs.remove(world);
        const holes = `${directory}/region.mca`;
        yield* Effect.sync(() => NodeChildProcess.execFileSync("truncate", ["-s", "200M", holes]));
        yield* fs.chown(holes, 1000, 1000);
        const sparse = yield* Effect.flip(backups.backup(scene.admin, scene.volume.id));
        assert.include(sparse, { _tag: "Conflict", code: "node_disk_full" });
        assert.include(sparse.message, "Not enough disk space for this backup: it needs 200");
        const after = (yield* fs.exists(scratch)) ? yield* fs.readDirectory(scratch) : [];
        assert.deepStrictEqual(after, []);
        yield* unharmed;
        yield* files.writeFile(scene.admin, unit.id, "/data/after.txt", encode("useful work"));

        yield* fs.remove(holes);
        const again = yield* backups.backup(scene.admin, scene.volume.id);
        const useful = yield* operationRunner.awaitOperation(again.operationId);
        assert.strictEqual(useful.state, "done", useful.error ?? "");
        yield* Lab.noLockOrderViolations;
      }),
    ),
  );

  it.effect(
    "ends a refused restore by itself, its server back, its archive gone and its originals kept",
    () =>
      Lab.live((dirs) =>
        Effect.gen(function* () {
          const scene = yield* Lab.setUp("/etc/eula.txt");
          const unit = yield* Lab.created(scene, Lab.echoGame(scene));
          const files = yield* Files;
          yield* files.writeFile(scene.admin, unit.id, "/data/empty.txt", new Uint8Array());
          yield* files.writeFile(
            scene.admin,
            unit.id,
            "/data/save with spaces.txt",
            encode("before"),
          );
          const backups = yield* Backups;
          const operationRunner = yield* OperationRunner;
          const backingUp = yield* backups.backup(scene.admin, scene.volume.id);
          const taken = yield* operationRunner.awaitOperation(backingUp.operationId);
          assert.strictEqual(taken.state, "done", taken.error ?? "");
          const listed = yield* backups.list(scene.admin, scene.project.id);
          const backup = yield* Effect.fromOption(Arr.head(listed.value));
          yield* files.writeFile(
            scene.admin,
            unit.id,
            "/data/save with spaces.txt",
            encode("durable original"),
          );
          const { directory } = yield* Lab.allocationOf(scene);
          const fs = yield* FileSystem.FileSystem;
          yield* fs.writeFileString(`${directory}/foreign.txt`, "root-owned original");
          const restoring = yield* backups.restore(scene.admin, backup.id, { keepStopped: false });
          const failed = yield* operationRunner.awaitOperation(restoring);
          assert.strictEqual(failed.state, "failed");
          assert.include(failed.error ?? "", "not owned by uid 1000\nNothing was changed.");
          assert.notInclude(failed.error ?? "", "Nothing was changed.\nNothing was changed.");
          const step = yield* Effect.fromOption(
            Arr.findFirst(
              failed.steps,
              (candidate) => candidate.tag === "lifecycle.restore.replace",
            ),
          );
          const worker = step.checkpoint.worker;
          assert.strictEqual(worker?.phase, "exited");
          if (worker?.phase !== "exited") return;
          assert.include(worker.logs, "not owned by uid 1000");
          const scratch = `${dirs.root}/volumes/.scratch/${failed.id}`;
          const original = yield* fs.readFileString(`${directory}/save with spaces.txt`);
          const foreign = yield* fs.readFileString(`${directory}/foreign.txt`);
          assert.strictEqual(original, "durable original");
          assert.strictEqual(foreign, "root-owned original");
          const left = yield* fs.exists(scratch);
          assert.isFalse(left, `the fetched archive is still at ${scratch}`);
          // Nothing was changed: the server the restore stopped runs again.
          yield* Lab.eventually(
            Effect.filterOrFail(
              Lab.unitNow(scene, unit.id),
              (found) => found.observedState === "running",
              (found) => NotRunning.make({ state: found.observedState }),
            ),
          );
          const readDb = yield* ReadDb;
          const locks = yield* readDb.read(
            ReadSql.use((sql) => sql`SELECT resource_key FROM operation_lock`.values),
          );
          assert.deepStrictEqual(locks, []);
          const engine = yield* Engine;
          const helpers = yield* engine.listContainers({ [Label.kind]: "helper" });
          assert.deepStrictEqual(helpers, []);
          const safety = yield* backups.list(scene.admin, scene.project.id);
          assert.isTrue(
            Arr.some(safety.value, (record) => record.kind === "safety" && record.state === "done"),
          );
          yield* Lab.noLockOrderViolations;
        }),
      ),
  );
});
