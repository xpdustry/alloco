import * as NodeFS from "node:fs";

import { Host } from "@alloco/runtime/host/Host.ts";
import * as HostLayer from "@alloco/runtime/host/Host.ts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as TestStore from "#store/TestStore.ts";

import * as Doctor from "./Doctor.ts";
import { seeded } from "./TestRecovery.ts";
import { sha256Of } from "./UpdateParts.ts";

const platform = Layer.mergeAll(HostLayer.layer(), TestStore.platform);

const whatOf = ({ problems }: { readonly problems: ReadonlyArray<Doctor.Problem> }) =>
  problems.map(({ what }) => what).join("\n");

describe("recover doctor", () => {
  it.effect("reports a healthy node as healthy, and lists its backups", () =>
    Effect.gen(function* () {
      const { dataDir, backupsDir, backupId } = yield* seeded;
      const report = yield* Doctor.examine({ dataDir, backupsDir });
      assert.isEmpty(report.problems);
      assert.isFalse(report.isRunning);
      assert.strictEqual(report.backups[0]?.id, backupId);
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect(
    "finds a damaged database and leaves it as it was, but trusts no copy of a live one",
    () =>
      Effect.gen(function* () {
        const host = yield* Host;
        const { dataDir, backupsDir } = yield* seeded;
        const file = TestStore.databaseFile(dataDir);
        const fd = NodeFS.openSync(file, "r+");
        NodeFS.writeSync(fd, Buffer.alloc(4096), 0, 4096, 4096 * 5);
        NodeFS.closeSync(fd);
        const before = yield* sha256Of(file);
        const report = yield* Doctor.examine({ dataDir, backupsDir });
        assert.include(whatOf(report), "fails SQLite's check");
        const after = yield* sha256Of(file);
        assert.strictEqual(after, before);
        assert.isFalse(NodeFS.existsSync(`${file}-shm`));

        yield* host.acquireStoreLock(`${dataDir}/store.lock`);
        const live = yield* Doctor.examine({ dataDir, backupsDir });
        assert.isTrue(live.isRunning);
        assert.include(whatOf(live), "could not be checked while the node runs");
      }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect("finds a missing key, another node's key, and a missing data directory", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { dataDir, backupsDir } = yield* seeded;
      const key = TestStore.keyFile(dataDir);
      yield* fs.writeFileString(key, "0".repeat(64));
      const wrong = yield* Doctor.examine({ dataDir, backupsDir });
      assert.include(whatOf(wrong), "does not match the key");
      yield* fs.remove(key);
      const missing = yield* Doctor.examine({ dataDir, backupsDir });
      assert.include(whatOf(missing), "master.key is missing");
      const unmounted = yield* Doctor.examine({ dataDir: `${dataDir}/unmounted`, backupsDir });
      assert.lengthOf(unmounted.problems, 1);
      assert.include(whatOf(unmounted), "does not contain a database");
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );
});
