import { Ids } from "@alloco/contract";
import { VolumeStartLocks } from "@alloco/core/locks/VolumeStartLocks.ts";
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import { assert, layer } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import * as TestStore from "#store/TestStore.ts";

import * as TestFiles from "../TestFiles.ts";
import { UnitFiles } from "../UnitFiles.ts";
import { VolumeWrites } from "../VolumeWrites.ts";
import * as PathAccess from "./PathAccess.ts";

layer(TestStore.platform, { buildPerTest: true })("PathAccess", (it) => {
  it.effect("preserves the order and arity of selected paths", () =>
    TestFiles.onNode(({ admin, unit }) =>
      Effect.gen(function* () {
        const { locate } = yield* PathAccess.make(undefined);
        const pair = yield* locate(admin, unit, (at) =>
          Effect.all([at("/data/from", "read"), at("/data/to")], { concurrency: 1 }),
        );
        // @ts-expect-error -- two paths cannot supply a third result.
        const [from, to, extra] = pair;
        assert.deepStrictEqual([from.relPath, to.relPath, extra], ["from", "to", undefined]);
      }),
    ),
  );

  it.effect("checks a write base only under the current lease for that volume", () =>
    TestFiles.onNode(({ admin, unit, volume }) =>
      Effect.gen(function* () {
        const { locate, checkBase } = yield* PathAccess.make(undefined);
        const writes = yield* VolumeWrites;
        const located = yield* locate(admin, unit, (at) => at("/data/new"));
        const base = { createOnly: true } as const;
        // @ts-expect-error -- a volume ID does not hold a serial lease.
        const raw = checkBase<never>(volume.id, located, base);
        // @ts-expect-error -- a direct writer without serialization cannot borrow the lease.
        const parallel = writes.direct<void, never, never>(volume.id, () => Effect.void);
        assert.isTrue(Effect.isEffect(raw) && Effect.isEffect(parallel));

        const previous = yield* writes.serialize(volume.id, (locked) => Effect.succeed(locked));
        // @ts-expect-error -- reacquiring the same volume cannot revive the previous lease.
        const stale = writes.serialize(volume.id, () => checkBase(previous, located, base));
        const expired = yield* Effect.exit(stale);
        assert.isTrue(Exit.isFailure(expired) && Cause.hasDies(expired.cause));
        const other = yield* Ids.make("vol");
        const mismatch = yield* Effect.flip(
          writes.serialize(other, (locked) => checkBase(locked, located, base)),
        );
        assert.strictEqual(mismatch._tag, "FilesPathRefused");
        yield* writes.direct(volume.id, (locked) => checkBase(locked, located, base), {
          serial: true,
        });
      }),
    ),
  );

  it.effect("checks the archive destination inside its volume start barrier", () =>
    TestFiles.onNode(({ admin, unit, volume, directory }) =>
      Effect.gen(function* () {
        const files = yield* UnitFiles;
        const host = yield* FakeHostControl;
        const starts = yield* VolumeStartLocks;
        yield* host.interceptOnce(
          "statPath",
          `${directory}/new.tar`,
          Effect.gen(function* () {
            const held = yield* starts.held;
            assert.include(held, volume.id);
            yield* host.addFile(`${directory}/new.tar`);
          }),
        );
        const conflict = yield* Effect.flip(
          files.compressArchive(admin, unit, ["/data/world"], "/data/new.tar", false),
        );
        assert.deepInclude(conflict, { _tag: "Conflict", code: "already_exists" });
      }),
    ),
  );
});
