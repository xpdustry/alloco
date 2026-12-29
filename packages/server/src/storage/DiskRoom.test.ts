import { Bytes } from "@alloco/contract";
import * as FakeHost from "@alloco/runtime/host/FakeHost.ts";
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";

import * as TestStore from "#store/TestStore.ts";

import { DiskRoom, layer as diskRoomLayer, reserveOf } from "./DiskRoom.ts";

const { MiB, GiB } = Bytes;
const VOLUMES = "/srv/alloco/volumes";
const SCRATCH = `${VOLUMES}/.scratch`;
const BACKUPS = "/srv/alloco/backups";

/** A filesystem of `totalBytes` with `freeBytes` beyond its reserve. */
const disk = (totalBytes: number, freeBytes: number) =>
  Option.some({
    availableBytes: freeBytes + reserveOf(totalBytes),
    totalBytes,
    blockBytes: 4096,
    availableFiles: 1_000_000,
    totalFiles: 1_000_000,
  });

const onNode = <A, E, R>(test: Effect.Effect<A, E, R>) =>
  Effect.flatMap(TestStore.dataDir, (directory) =>
    test.pipe(
      TestStore.boot(
        diskRoomLayer({ volumesDir: VOLUMES }).pipe(
          Layer.provideMerge(TestStore.database(directory)),
          Layer.provideMerge(FakeHost.layer),
        ),
      ),
    ),
  );

layer(TestStore.platform, { buildPerTest: true })("DiskRoom", (it) => {
  it("keeps 5% of a filesystem, at least 256 MiB and at most 8 GiB", () => {
    assert.deepStrictEqual([1 * GiB, 100 * GiB, 2048 * GiB].map(reserveOf), [
      256 * MiB,
      5 * GiB,
      8 * GiB,
    ]);
  });

  it.effect("adds up the claims on one filesystem, and holds them until their scope closes", () =>
    onNode(
      Effect.gen(function* () {
        const host = yield* FakeHostControl;
        const room = yield* DiskRoom;
        const claims = [
          { path: SCRATCH, bytes: 40 * MiB },
          { path: BACKUPS, bytes: 40 * MiB },
        ];
        // Scratch and backups are on one disk, then each on its own.
        yield* host.setStorage("/srv", disk(200 * GiB, 60 * MiB));
        const refused = yield* Effect.flip(room.check("this backup", claims));
        assert.strictEqual(
          refused._tag === "NoDiskRoom" ? refused.general : refused._tag,
          "Not enough disk space for this backup: it needs 80 MiB. Free up space on the node and try again.",
        );
        yield* host.setStorage(BACKUPS, disk(200 * GiB, 60 * MiB));
        const scope = yield* Scope.make();
        yield* room.admit("this backup", claims).pipe(Scope.provide(scope));
        const left = yield* room.room;
        assert.strictEqual(left, 20 * MiB);
        yield* Effect.flip(room.check("this restore", claims));
        yield* Scope.close(scope, Exit.void);
        yield* room.check("this restore", claims);
        // A sender may send more than it said, until it is refused.
        yield* Effect.gen(function* () {
          yield* room.admit("this upload", [{ path: SCRATCH, bytes: 1, written: () => 40 * MiB }]);
          const beside = yield* room.room;
          assert.strictEqual(beside, 60 * MiB);
        }).pipe(Effect.scoped);
        yield* host.setStorage(VOLUMES, disk(80 * GiB, -1));
        const none = yield* room.room;
        assert.strictEqual(none, 0);
      }),
    ),
  );
});
