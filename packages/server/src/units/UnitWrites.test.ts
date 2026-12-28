import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { expectTypeOf } from "vitest";

import { mutateInTx, placesOf } from "#storage/ManagedFilePlacement.ts";
import * as TestFiles from "#storage/TestFiles.ts";
import { type CommitBody, CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as TestStore from "#store/TestStore.ts";

import { NO_FILES } from "./UnitSpecs.ts";
import { writeFiles, writeMounts } from "./UnitWrites.ts";

layer(TestStore.platform, { buildPerTest: true })("UnitWrites", (it) => {
  it.effect("binds file and mount changes to the unit checked for redactions", () =>
    TestFiles.onNode(({ unit }) =>
      Effect.gen(function* () {
        const commits = yield* CommitCoordinator;
        const files = writeFiles(
          {
            ...NO_FILES,
            managedFiles: [{ target: "/data/test", content: "test", executable: false }],
          },
          1,
        );
        const mounts = writeMounts({ attach: [], detach: [] }, null, 1);
        type CommitServices = Effect.Services<CommitBody<unknown, unknown>>;
        // @ts-expect-error -- a commit alone cannot change recipe files.
        expectTypeOf<Effect.Services<typeof files>>().toExtend<CommitServices>();
        // @ts-expect-error -- changing mount placement needs the same redaction check.
        expectTypeOf<Effect.Services<typeof mounts>>().toExtend<CommitServices>();
        yield* commits.commit(
          mutateInTx(unit, Effect.as(Effect.andThen(files, mounts), { result: undefined })),
        );
        const placed = yield* (yield* ReadDb).read(placesOf(unit));
        assert.deepStrictEqual(
          placed.map((file) => [file.unitId, file.relPath]),
          [[unit, "test"]],
        );
      }),
    ),
  );
});
