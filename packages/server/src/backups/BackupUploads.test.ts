/** A backup to a bucket uploads its archive while the pack worker still writes it. */
import { sha256Hex } from "@alloco/core/crypto/Crypto.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import * as AllocoWorker from "@alloco/runtime/worker/AllocoWorker.ts";
import * as TestWorker from "@alloco/runtime/worker/TestWorker.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";

import * as TestAccess from "#access/TestAccess.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import * as TestStore from "#store/TestStore.ts";

import * as BackupCopySteps from "./BackupCopySteps.ts";
import * as BackupScratch from "./BackupScratch.ts";
import * as BackupStepStates from "./BackupStepStates.ts";
import { BackupStore } from "./store/BackupStore.ts";
import { PART_BYTES } from "./store/S3Store.ts";
import * as TestS3 from "./store/TestS3.ts";
import { keepIn, keyOf, firstRecord, onNode, ran, type Scene } from "./TestBackups.ts";

/** Three whole parts and some of a fourth, no two alike. */
const ARCHIVE = Arr.reduce(Arr.range(0, 3), new Uint8Array(3 * PART_BYTES + 100), (bytes, part) =>
  bytes.fill(part + 1, part * PART_BYTES, (part + 1) * PART_BYTES),
);

/**
 * A scheduled backup to `stub` whose pack has written its archive but not ended until `pack` is
 * released. `parted` is done once the bucket holds every whole part but the last, which waits for the next.
 */
const packing = Effect.fn("packing")(function* (scene: Scene, tamper?: TestS3.Tamper) {
  const parted = yield* Deferred.make<void>();
  const pack = yield* Deferred.make<void>();
  let parts = 0;
  const stub = yield* TestS3.stubServerWith((call, answer) => {
    const reply = tamper === undefined ? answer : tamper(call, answer);
    if (call.method !== "PUT") return reply;
    return Effect.tap(reply, () => {
      parts += 1;
      return parts === 2 ? Deferred.succeed(parted, undefined) : Effect.void;
    });
  });
  yield* keepIn(scene, stub);
  yield* Ref.set(scene.script.archive, ARCHIVE);
  yield* Ref.set(scene.script.copyResult, { status: "ok", snapshotted: true });
  yield* Ref.set(scene.script.duringPack, Deferred.await(pack));
  return { stub, parted, pack };
});

/**
 * Waits for those parts to land, then checks the upload goes no further while the pack still
 * runs: whole requests come and go, time enough for the rest of the archive to follow if it could.
 */
const heldAtParts = Effect.fn("heldAtParts")(function* (
  stub: TestS3.Stub,
  parted: Deferred.Deferred<void>,
) {
  yield* Deferred.await(parted);
  const store = yield* BackupStore;
  yield* Effect.forEach(Arr.range(1, 50), () => store.head(TestS3.s3(stub), "another.tar"), {
    concurrency: 1,
  });
  assert.strictEqual(stub.uploads.size, 1);
  assert.lengthOf(
    Arr.filter(stub.requests, (line) => line.startsWith("PUT ")),
    2,
  );
  assert.isFalse(Arr.some(stub.requests, isCompletion));
});

const isCompletion = (line: string) => /^POST .*uploadId=/u.test(line);

const nothingLeft = Effect.fn("nothingLeft")(function* (scene: Scene, stub: TestS3.Stub) {
  assert.strictEqual(stub.objects.size, 0);
  assert.strictEqual(stub.uploads.size, 0, "parts still occupy the bucket");
  const host = yield* Host;
  const scratch = BackupScratch.scratchRootOf(scene.volumesDir);
  const left = yield* host.listDir(scratch, "", { limit: 100 });
  assert.deepStrictEqual(left._tag === "listed" ? left.entries : undefined, []);
  const workers = yield* TestWorker.live;
  assert.deepStrictEqual(workers, []);
  const locks = yield* TestAccess.select`SELECT resource_key FROM operation_lock`;
  assert.deepStrictEqual(locks, []);
});

layer(TestStore.platform, { buildPerTest: true })("uploading while packing", (it) => {
  it.effect("sends whole parts early, and completes only once the pack succeeded", () =>
    onNode(function* (scene, backups) {
      const { stub, parted, pack } = yield* packing(scene);
      const backup = yield* Effect.forkChild(ran(backups.scheduled(scene.volume.id)));
      yield* heldAtParts(stub, parted);
      yield* Deferred.succeed(pack, undefined);
      const done = yield* Fiber.join(backup);
      assert.strictEqual(done.state, "done", done.error ?? "");
      const record = yield* firstRecord(scene);
      assert.deepInclude(record, { sizeBytes: ARCHIVE.length, sha256: sha256Hex(ARCHIVE) });
      const stored = stub.objects.get(`node-a/${yield* keyOf(record.id)}`) ?? "";
      assert.strictEqual(sha256Hex(stored), sha256Hex(ARCHIVE));
      assert.strictEqual(stub.uploads.size, 0);
    }),
  );

  it.effect("packs a few snapshots at once, and the next once one is done", () =>
    onNode(function* (scene, backups) {
      const { pack } = yield* packing(scene);
      const runner = yield* OperationRunner;
      const most = BackupCopySteps.PACKS_AT_ONCE;
      const copied = (count: number) =>
        TestAccess.select`
          SELECT count(*) FROM operation_step
          WHERE tag = ${BackupStepStates.STEPS.copy} AND state = 'done'
        `.pipe(
          Effect.tap(() => Effect.yieldNow),
          Effect.repeat({ until: ([row]) => Number(row?.[0]) === count }),
        );
      // Each copy frees the volume for the next backup; the packs all come after.
      const ids = yield* Effect.forEach(
        Arr.range(1, most + 1),
        (count) => Effect.tap(backups.scheduled(scene.volume.id), () => copied(count)),
        { concurrency: 1 },
      );
      const packs = Ref.get(scene.script.packs);
      yield* packs.pipe(
        Effect.tap(() => Effect.yieldNow),
        Effect.repeat({ until: (started) => started.length >= most }),
      );
      // Time for a pack past the cap to start: whole queries come and go meanwhile.
      yield* Effect.forEach(Arr.range(1, 200), () => copied(most + 1), { concurrency: 1 });
      assert.lengthOf(yield* packs, most);
      yield* Deferred.succeed(pack, undefined);
      for (const id of ids) {
        const done = yield* runner.awaitOperation(id);
        assert.strictEqual(done.state, "done", done.error ?? "");
      }
      assert.lengthOf(yield* packs, most + 1);
    }),
  );

  it.effect("never makes an object of an archive whose pack failed", () =>
    onNode(function* (scene, backups) {
      const { stub, parted, pack } = yield* packing(scene);
      yield* Ref.set(scene.script.packExit, AllocoWorker.EXIT_DISK_FULL);
      yield* Ref.set(scene.script.packResult, { status: "disk_full", detail: "no space left" });
      const backup = yield* Effect.forkChild(ran(backups.scheduled(scene.volume.id)));
      yield* heldAtParts(stub, parted);
      yield* Deferred.succeed(pack, undefined);
      const failed = yield* Fiber.join(backup);
      assert.strictEqual(failed.state, "failed");
      assert.include(failed.error ?? "", "the volume's backup ran out of scratch space");
      assert.isFalse(Arr.some(stub.requests, isCompletion));
      yield* nothingLeft(scene, stub);
    }),
  );

  it.effect("stops the pack when the bucket refuses the upload", () =>
    onNode(function* (scene, backups) {
      const { stub } = yield* packing(scene, (call, answer) =>
        call.params.get("partNumber") === "2"
          ? Effect.succeed(TestS3.s3Error(403, "AccessDenied"))
          : answer,
      );
      const failed = yield* ran(backups.scheduled(scene.volume.id));
      assert.strictEqual(failed.state, "failed");
      assert.isTrue(Arr.some(stub.requests, (line) => line.includes("partNumber=2")));
      assert.lengthOf(yield* Ref.get(scene.script.packs), 1);
      yield* nothingLeft(scene, stub);
    }),
  );

  it.effect("resumes the same pack after a restart, and uploads the archive from its start", () =>
    onNode(function* (scene, backups) {
      const { stub, parted, pack } = yield* packing(scene);
      // What a restart does to the step: its fiber ends, then it runs again from its checkpoint.
      yield* Ref.set(scene.script.aroundRun, (tag, run) =>
        tag === BackupStepStates.STEPS.store
          ? Effect.gen(function* () {
              const first = yield* Effect.forkChild(run);
              yield* Deferred.await(parted);
              yield* Fiber.interrupt(first);
              assert.strictEqual(stub.uploads.size, 0, "the upload it cut off was left behind");
              yield* Deferred.succeed(pack, undefined);
              yield* run;
            })
          : run,
      );
      const done = yield* ran(backups.scheduled(scene.volume.id));
      assert.strictEqual(done.state, "done", done.error ?? "");
      assert.lengthOf(yield* Ref.get(scene.script.packs), 1);
      assert.strictEqual(
        yield* Ref.get(scene.script.follows),
        1,
        "only the first upload may follow the growing archive",
      );
      const record = yield* firstRecord(scene);
      const stored = stub.objects.get(`node-a/${yield* keyOf(record.id)}`) ?? "";
      assert.strictEqual(sha256Hex(stored), sha256Hex(ARCHIVE));
      assert.strictEqual(record.sha256, sha256Hex(ARCHIVE));
      assert.strictEqual(stub.uploads.size, 0);
    }),
  );
});
