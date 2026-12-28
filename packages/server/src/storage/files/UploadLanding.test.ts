import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as TestAccess from "#access/TestAccess.ts";
import { FailpointsControl } from "#store/FailpointsControl.ts";
import * as TestStore from "#store/TestStore.ts";

import * as TestFiles from "../TestFiles.ts";

layer(TestStore.platform, { buildPerTest: true })("Upload landing", (it) => {
  it.effect(
    "remembers a recovered rename when cleanup loses its commit after deleting the parts",
    () =>
      TestFiles.onNode(({ admin, unit, directory }) =>
        Effect.gen(function* () {
          const files = yield* TestFiles.settling;
          const host = yield* FakeHostControl;
          const failpoints = yield* FailpointsControl;
          const bytes = new TextEncoder().encode("abc");
          const upload = yield* files.createUpload(admin, unit, "/data/world.zip", bytes.length, {
            createOnly: true,
          });
          yield* files.appendChunk(admin, upload.id, 0, bytes);
          const complete = files.completeUpload(admin, upload.id);
          yield* host.interceptOnce(
            "invalidateDiskUsageCache",
            directory,
            failpoints.arm("beforeCommit"),
          );
          const interrupted = yield* Effect.flip(complete);
          assert.isTrue(TestFiles.isOperationEnded(interrupted));
          const staged =
            yield* TestAccess.select`SELECT landing, completed_at FROM upload WHERE id = ${upload.id}`;
          assert.deepStrictEqual(staged, [[1, null]]);
          const staging = `${TestFiles.VOLUMES}/.uploads/${upload.id}`;
          yield* host.interceptOnce("removeTree", staging, failpoints.arm("beforeCommit"));
          const failed = yield* Effect.flip(complete);
          assert.isTrue(TestFiles.isOperationEnded(failed));
          const removed = yield* host.entry(staging);
          assert.isUndefined(removed);
          const marked =
            yield* TestAccess.select`SELECT completed_at IS NOT NULL FROM upload WHERE id = ${upload.id}`;
          assert.deepStrictEqual(marked, [[1]]);
          yield* files.completeUpload(admin, upload.id);
          const left = yield* TestAccess.select`SELECT id FROM upload WHERE id = ${upload.id}`;
          assert.isEmpty(left);
        }),
      ),
  );
});
