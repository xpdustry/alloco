import { Ids } from "@alloco/contract";
import * as EventBus from "@alloco/core/events/EventBus.ts";
import { FakeEngineControl } from "@alloco/runtime/engine/FakeEngine.ts";
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import { QuotaGuard } from "@alloco/runtime/host/QuotaGuard.ts";
import { assert, it, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";

import { Volumes } from "#storage/VolumeService.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";
import { GiB, IMAGE, onNode, volume, write } from "#units/TestLifecycleHarness.ts";

import { NodeSelf } from "./NodeContainer.ts";
import { NodeProbe } from "./NodeProbe.ts";
import { imageBytesOf } from "./StorageUses.ts";

const BACKUPS = "/srv/alloco/backups";
const CONTAINERD = "/var/lib/containerd";
const ELSEWHERE = Option.some({
  availableBytes: 1,
  totalBytes: 1,
  blockBytes: 1,
  availableFiles: 1,
  totalFiles: 1,
});

const installed = Effect.provideService(NodeSelf, {
  container: Effect.succeedNone,
  storageDir: Effect.succeedSome(CONTAINERD),
  lastUpdate: Effect.succeedNone,
});

/** 1 GiB short of the 10% that must be free. */
const TIGHT = { device: "/", availableBytes: 10 * GiB, totalBytes: 110 * GiB };

const setFree = (availableBytes: number) =>
  Effect.flatMap(FakeHostControl, (host) =>
    host.setProbe({
      storageHeadroom: {
        ...TIGHT,
        availableBytes,
        blockBytes: 4096,
        availableFiles: 1e7,
        totalFiles: 1e7,
      },
    }),
  );

const headroom = Effect.flatMap(NodeProbe, ({ runSystem }) => runSystem).pipe(
  installed,
  Effect.map(({ checks }) => checks.find(({ id }) => id === "storage-headroom")?.storage),
);

const backup = Effect.fn("backup")(function* (
  of: { readonly id: Ids.VolumeId; readonly projectId: Ids.ProjectId },
  destination: string,
  bytes: number,
) {
  const id = yield* Ids.make("bak");
  yield* write(
    WriteSql.use(
      (sql) => sql`
        INSERT INTO backup (id, project_id, volume_id, volume_name, destination_json, kind,
          format, object_key, state, size_bytes, sha256, created_at, finished_at)
        VALUES (${id}, ${of.projectId}, ${of.id}, 'v', ${destination}, 'manual', 'tar.zst', ${id},
          'done', ${bytes}, 'aa', 0, 0)
      `,
    ),
  );
});

it("counts a layer that images share once", () => {
  const base = ["sha256:base", 3 * GiB] as const;
  const images = [
    { layers: [base, ["sha256:a", GiB] as const] },
    { layers: [base, ["sha256:b", GiB] as const] },
  ];
  assert.strictEqual(imageBytesOf(images), 5 * GiB);
});

layer(TestStore.platform, { buildPerTest: true })("system/StorageUses", (it) => {
  it.effect("adds up what was measured, largest volumes first, and never walks a volume", () =>
    onNode(
      function* (scene) {
        const host = yield* FakeHostControl;
        const volumes = yield* Volumes;
        yield* setFree(TIGHT.availableBytes);
        const names = ["a", "b", "c", "d", "e", "f"];
        const made = yield* Effect.forEach(names, (name) => volume(scene, name), {
          concurrency: 1,
        });
        yield* Effect.forEach(
          made,
          ({ directory }, index) =>
            host.setUsage(directory, { bytesUsed: (index + 1) * GiB, inodesUsed: 1 }),
          { concurrency: 1, discard: true },
        );
        const [first, ...rest] = made;
        assert.ok(first);
        yield* Effect.forEach(rest, ({ id }) => volumes.measureUsage(id), {
          concurrency: 1,
          discard: true,
        });
        const partly = yield* headroom;
        assert.isNull(partly?.volumeBytes, "one volume is not measured yet");
        assert.isNull(partly?.otherBytes);
        assert.lengthOf(partly?.largestVolumes ?? [], 3);

        yield* volumes.measureUsage(first.id);
        yield* (yield* FakeEngineControl).setImageSize(IMAGE, 4 * GiB);
        const cache = "/srv/alloco/volumes/.builds/cache";
        const quotaProject = 2 ** 30;
        yield* write(
          WriteSql.use(
            (sql) => sql`
              INSERT INTO build_quota (owner_id, quota_project_id, created_at)
              VALUES (${scene.project.id}, ${quotaProject}, 0)
            `,
          ),
        );
        const cacheDir = `${cache}/${scene.project.id}`;
        yield* host.addDirectory(cacheDir);
        yield* (yield* Host).setVolumeQuota(cacheDir, {
          projectId: quotaProject,
          bytesCap: 20 * GiB,
          inodesCap: 100_000,
        });
        yield* host.setUsage(cacheDir, { bytesUsed: 5 * GiB, inodesUsed: 1 });
        const at = { id: first.id, projectId: scene.project.id };
        yield* backup(at, '{"kind":"local"}', 3 * GiB);
        yield* backup(at, '{"kind":"s3"}', 50 * GiB);
        yield* (yield* QuotaGuard).settle(true);

        const all = yield* headroom;
        assert.deepInclude(all, {
          neededBytes: GiB,
          volumeBytes: 21 * GiB,
          buildCacheBytes: 5 * GiB,
          imageBytes: 4 * GiB,
          backupBytes: 3 * GiB,
          otherBytes: (100 - 21 - 5 - 4 - 3) * GiB,
        });
        assert.deepStrictEqual(
          Arr.map(all?.largestVolumes ?? [], (each) => [each.volume.name, each.bytes / GiB]),
          [
            ["f", 6],
            ["e", 5],
            ["d", 4],
          ],
        );
        yield* setFree(50 * GiB);
        assert.isUndefined(yield* headroom, "a disk with room is not looked into");
      },
      { backupsDir: BACKUPS },
    ),
  );

  it.effect("counts nothing for images and backups on another disk, or where nothing says", () =>
    onNode(
      function* (scene) {
        const host = yield* FakeHostControl;
        yield* setFree(TIGHT.availableBytes);
        const { id } = yield* volume(scene, "world");
        yield* backup({ id, projectId: scene.project.id }, '{"kind":"local"}', 3 * GiB);
        yield* (yield* FakeEngineControl).setImageSize(IMAGE, 4 * GiB);
        yield* host.setStorage(CONTAINERD, ELSEWHERE);
        yield* host.setStorage(BACKUPS, ELSEWHERE);
        assert.deepInclude(yield* headroom, { imageBytes: 0, backupBytes: 0 });
        yield* host.setStorage(CONTAINERD, Option.none());
        yield* host.setStorage(BACKUPS, Option.none());
        assert.deepInclude(yield* headroom, { imageBytes: null, backupBytes: null });
      },
      { backupsDir: BACKUPS },
    ),
  );

  it.effect("does not announce Node Health because a measured size moved", () =>
    onNode(function* (scene) {
      const host = yield* FakeHostControl;
      const { id, directory } = yield* volume(scene, "world");
      const volumes = yield* Volumes;
      yield* setFree(TIGHT.availableBytes);
      const live = yield* (yield* EventBus.EventBus).subscribe({});
      const measure = Effect.fn("measure")(function* (bytesUsed: number) {
        yield* host.setUsage(directory, { bytesUsed, inodesUsed: 1 });
        yield* (yield* Host).invalidateDiskUsageCache(directory);
        yield* volumes.measureUsage(id);
        return yield* headroom;
      });
      yield* measure(GiB);
      yield* Queue.clear(live);
      const later = yield* measure(2 * GiB);
      assert.strictEqual(later?.volumeBytes, 2 * GiB);
      assert.deepStrictEqual(yield* Queue.clear(live), []);
    }),
  );
});
