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
  it.effect("keeps 5% of a filesystem, at least 256 MiB and at most 8 GiB", () =>
    Effect.sync(() => {
      assert.strictEqual(reserveOf(1 * GiB), 256 * MiB);
      assert.strictEqual(reserveOf(100 * GiB), 5 * GiB);
      assert.strictEqual(reserveOf(2048 * GiB), 8 * GiB);
    }),
  );

  it.effect(
    "refuses what does not fit beyond the reserve, saying how much is needed and free",
    () =>
      onNode(
        Effect.gen(function* () {
          const host = yield* FakeHostControl;
          const room = yield* DiskRoom;
          yield* host.setStorage(VOLUMES, disk(200 * GiB, 1 * MiB));
          const refused = yield* Effect.flip(
            room.check("this backup", [{ path: SCRATCH, bytes: 40 * MiB }]),
          );
          assert.strictEqual(
            refused.message,
            "Not enough disk space for this backup: it needs 40 MiB, and only 1 MiB is usable (8 GiB free, 8 GiB reserved for the host). Free up space on the node and try again.",
          );
          yield* room.check("this backup", [{ path: SCRATCH, bytes: 1 * MiB }]);
        }),
      ),
  );

  it.effect("says what is free and what the host keeps when the disk is already below it", () =>
    onNode(
      Effect.gen(function* () {
        const host = yield* FakeHostControl;
        const room = yield* DiskRoom;
        // 80 GiB keeps 4 GiB for the host; 3.9 GiB is free.
        yield* host.setStorage(
          VOLUMES,
          Option.some({
            availableBytes: Math.round(3.9 * GiB),
            totalBytes: 80 * GiB,
            blockBytes: 4096,
            availableFiles: 1_000_000,
            totalFiles: 1_000_000,
          }),
        );
        const refused = yield* Effect.flip(
          room.check("this backup", [{ path: SCRATCH, bytes: 40 * MiB }]),
        );
        assert.include(refused, {
          freeBytes: 0,
          availableBytes: Math.round(3.9 * GiB),
          reserveBytes: 4 * GiB,
        });
        assert.strictEqual(
          refused.message,
          "Not enough disk space for this backup: it needs 40 MiB, and none is usable (3.9 GiB free, 4 GiB reserved for the host). Free up space on the node and try again.",
        );
      }),
    ),
  );

  it.effect("adds up claims on one filesystem and keeps others apart", () =>
    onNode(
      Effect.gen(function* () {
        const host = yield* FakeHostControl;
        const room = yield* DiskRoom;
        // Scratch and the node's backups on one disk: a local backup needs its size twice.
        yield* host.setStorage("/srv", disk(200 * GiB, 60 * MiB));
        const twice = [
          { path: SCRATCH, bytes: 40 * MiB },
          { path: BACKUPS, bytes: 40 * MiB },
        ];
        const refused = yield* Effect.flip(room.check("this backup", twice));
        assert.include(refused, { neededBytes: 80 * MiB, freeBytes: 60 * MiB });
        // Backups on a disk of their own: each fits where it lands.
        yield* host.setStorage(BACKUPS, disk(200 * GiB, 60 * MiB));
        yield* room.check("this backup", twice);
      }),
    ),
  );

  it.effect("holds an admission until its scope closes, so two never share free space", () =>
    onNode(
      Effect.gen(function* () {
        const host = yield* FakeHostControl;
        const room = yield* DiskRoom;
        yield* host.setStorage(VOLUMES, disk(200 * GiB, 100 * MiB));
        const first = yield* Scope.make();
        yield* room
          .admit("this backup", [{ path: SCRATCH, bytes: 70 * MiB }])
          .pipe(Scope.provide(first));
        const second = yield* Effect.flip(
          room.check("this restore", [{ path: SCRATCH, bytes: 70 * MiB }]),
        );
        assert.include(second, { what: "this restore", freeBytes: 30 * MiB, heldBytes: 70 * MiB });
        assert.include(second.message, "70 MiB held by other operations");
        yield* Scope.close(first, Exit.void);
        yield* room.check("this restore", [{ path: SCRATCH, bytes: 70 * MiB }]);
      }),
    ),
  );
});
