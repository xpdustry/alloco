import * as BunSqlite from "bun:sqlite";

import * as SelfContainers from "@alloco/runtime/engine/SelfContainerSpecs.ts";
import * as HostBinary from "@alloco/server/system/HostBinary.ts";
import { failedLogOf, nodeSpec, UPDATE_LABEL } from "@alloco/server/system/Launch.ts";
import * as Updater from "@alloco/server/system/Updater.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as Lab from "./Lab.ts";
import * as UpdaterLab from "./UpdaterLab.ts";

const PORT = 4186;
const NAME = "alloco-lab-node";

const answering = (version: string) => UpdaterLab.readyAt(PORT, NAME, version);

layer(UpdaterLab.platform, { excludeTestServices: true })("Lab 4: updater", (it) => {
  it.effect("updates to done and rolls a broken build back", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const containers = yield* SelfContainers.SelfContainers;
      const worker = yield* Lab.workerImage;
      const [v1, v2, v3] = yield* Effect.all(
        [UpdaterLab.buildNode(1), UpdaterLab.buildNode(2), UpdaterLab.buildNode(3)],
        {
          concurrency: "unbounded",
        },
      );
      const { launch, data, settingsFile, layout } = yield* UpdaterLab.launchOf(
        NAME,
        PORT,
        "updater",
      );
      yield* HostBinary.place(layout.binDir, v1);
      yield* UpdaterLab.hostRuns(layout.binary, UpdaterLab.versionOf(1));
      const { texts: logs } = yield* UpdaterLab.collected(launch.logDir);

      // v1, started by hand: no digest of its own, as a node from before any update.
      const first = yield* containers.create(nodeSpec(launch, { id: v1, digest: undefined }));
      yield* containers.start(first);
      const v1Report = yield* answering(UpdaterLab.versionOf(1));
      assert.strictEqual(v1Report.buildId, UpdaterLab.versionOf(1));

      const done = yield* Updater.run({
        dataDir: data,
        updateId: "lab-v1-v2",
        // Only the builder: a gateway image would make these nodes bind 80 and 443.
        target: { image: v2, version: UpdaterLab.versionOf(2), digest: v2, builderImage: worker },
        version: UpdaterLab.versionOf(1),
        deadlineSeconds: 60,
        settleSeconds: UpdaterLab.SETTLE_SECONDS,
        container: NAME,
      });
      assert.strictEqual(done.stage, "done");
      yield* UpdaterLab.hostRuns(layout.binary, UpdaterLab.versionOf(2));
      const released = yield* fs.readFileString(settingsFile);
      assert.include(released, `"ALLOCO_BUILDER_IMAGE":"${worker}"`);
      const v2Report = yield* answering(UpdaterLab.versionOf(2));
      assert.strictEqual(v2Report.buildId, v2);
      const swapped = yield* UpdaterLab.nodeNamed(NAME);
      assert.strictEqual(swapped.imageId, v2);
      assert.strictEqual(swapped.restartPolicy, "always");
      assert.strictEqual(swapped.env["ALLOCO_UPDATE_ID"], "lab-v1-v2");
      const old = yield* UpdaterLab.named(first);
      assert.isTrue(Option.isNone(old), "the old container is gone");

      // With the update done, the boot guard lets the new node boot again.
      yield* containers.stop(swapped.id, { timeoutSeconds: 10 });
      yield* containers.start(swapped.id);
      yield* answering(UpdaterLab.versionOf(2));

      const rolledBack = yield* Updater.run({
        dataDir: data,
        updateId: "lab-v2-v3",
        target: { image: v3, version: UpdaterLab.versionOf(3), digest: v3, builderImage: v1 },
        version: UpdaterLab.versionOf(2),
        deadlineSeconds: 10,
        container: NAME,
      });
      // v3 ran its migration and exited: only then did it reach the store.
      assert.strictEqual(rolledBack.stage, "rolled_back", rolledBack.failure ?? "");
      assert.include(rolledBack.failure, `${UpdaterLab.versionOf(3)} failed to start`);
      // It exited, so the check failed at once, and only its log stays.
      assert.include(rolledBack.failure, "the container");
      const failedLog = failedLogOf(launch);
      assert.include(rolledBack.failure, failedLog);
      const isKept = yield* fs.exists(failedLog);
      assert.isTrue(isKept);
      // The rollback put back the launch settings v2 ran with, its builder image too.
      const putBack = yield* fs.readFileString(settingsFile);
      assert.strictEqual(putBack, released);
      yield* answering(UpdaterLab.versionOf(2));
      yield* UpdaterLab.hostRuns(layout.binary, UpdaterLab.versionOf(2));
      // The previous version runs in a container made again, never the one the update stopped.
      const restored = yield* UpdaterLab.nodeNamed(NAME);
      assert.strictEqual(restored.imageId, v2);
      assert.notStrictEqual(restored.id, swapped.id);
      assert.strictEqual(restored.labels[UPDATE_LABEL], "lab-v2-v3.previous");
      assert.strictEqual(restored.restartPolicy, "always");
      yield* containers.stop(restored.id, { timeoutSeconds: 10 });
      const database = path.join(data, "alloco.db");
      const store = new BunSqlite.Database(database, { readonly: true });
      const marker = store
        .prepare<Record<string, unknown>, []>(
          "SELECT name FROM sqlite_master WHERE name = 'lab_v3_marker'",
        )
        .all();
      store.close();
      assert.deepStrictEqual(marker, [], "the rollback restored the store from before v3");

      const texts = yield* logs;
      const own = yield* fs.readFileString(path.join(data, "log", "alloco.log"));
      const boots = Arr.flatMap(own.split("\n"), (line) =>
        line.includes('"message":"node.boot"')
          ? [/"version":"(?<version>[^"]+)"/u.exec(line)?.groups?.["version"]]
          : [],
      );
      assert.deepStrictEqual(
        boots,
        Arr.map([1, 2, 2, 2], UpdaterLab.versionOf),
        "v3 only migrated",
      );
      assert.notInclude(own, Lab.LOCK_ORDER_VIOLATION);
      for (const [file, text] of texts) assert.notInclude(text, '"level":"INFO"', file);
      for (const [file, text] of texts) assert.notInclude(text, Lab.LOCK_ORDER_VIOLATION, file);
      yield* Lab.noLockOrderViolations;
    }),
  );
});
