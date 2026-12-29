import * as NodeFSP from "node:fs/promises";

import { Access } from "@alloco/contract";
import { sha256Hex } from "@alloco/core/crypto/Crypto.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import type { Principal } from "#access/PrincipalLoader.ts";
import * as TestAccess from "#access/TestAccess.ts";
import { FailpointsControl } from "#store/FailpointsControl.ts";
import { Conflict } from "#store/StoreErrors.ts";
import * as TestStore from "#store/TestStore.ts";
import { expectValue } from "#units/TestLifecycle.ts";

import { Backups, layer as backupsLayer } from "./Backups.ts";
import {
  addVolume,
  ends,
  refuses,
  keyOf,
  managedEula,
  MiB,
  onNode,
  restore,
  type Scene,
  server,
  setFree,
  settle,
  statesOf,
  WORKER,
  workersOf,
  write,
} from "./TestBackups.ts";

const ARCHIVE = new TextEncoder().encode("an archive from another host");

const bodyOf = (bytes: Uint8Array) => Stream.make(bytes);

const uploading = (
  scene: Scene,
  input: {
    readonly bytes?: Uint8Array;
    readonly declaredBytes?: number | undefined;
    readonly body?: Stream.Stream<Uint8Array, Conflict>;
    readonly as?: Principal;
  } = {},
) =>
  Effect.flatMap(Backups, (backups) => {
    const bytes = input.bytes ?? ARCHIVE;
    return backups.upload(input.as ?? scene.admin, scene.volume.id, {
      declaredBytes: "declaredBytes" in input ? input.declaredBytes : bytes.byteLength,
      body: input.body ?? bodyOf(bytes),
    });
  });

const uploads = TestAccess.select`
  SELECT state, format, size_bytes, uploaded_by IS NOT NULL, expires_at IS NOT NULL
  FROM backup WHERE kind = 'uploaded' ORDER BY seq`;

/** The objects the node's backup store holds for the scene's volume, temp files included. */
const storedOf = (scene: Scene) =>
  Effect.promise(() =>
    NodeFSP.readdir(`${scene.backupsDir}/${scene.volume.id}`).catch(
      (): ReadonlyArray<string> => [],
    ),
  );

layer(TestStore.platform, { buildPerTest: true })("uploads", (it) => {
  it.effect("stores an upload, then restores it like a backup, after a safety backup", () =>
    onNode(function* (scene, backups) {
      const writer = yield* server(scene, "paper", "game");
      yield* managedEula(writer);
      const record = yield* uploading(scene);
      assert.deepInclude(record, {
        kind: "uploaded",
        state: "done",
        format: "tar",
        sizeBytes: ARCHIVE.byteLength,
        sha256: sha256Hex(ARCHIVE),
        includesManagedFiles: false,
        saveUnconfirmed: false,
      });
      const key = yield* keyOf(record.id);
      assert.match(
        key,
        new RegExp(`^${scene.volume.id}/${record.id}\\.[0-9a-z]{8}\\.upload$`, "u"),
      );
      yield* expectValue(storedOf(scene), [key.slice(key.indexOf("/") + 1)]);

      // A restore that fails keeps the upload for another.
      const expiry = TestAccess.select`SELECT expires_at FROM backup WHERE id = ${record.id}`;
      const before = yield* expiry;
      yield* Ref.set(scene.script.copyExit, 1);
      yield* ends(restore(scene, record.id), "failed");
      yield* expectValue(expiry, before);
      yield* Ref.set(scene.script.copyExit, 0);
      yield* Ref.set(scene.script.checkJobs, []);

      yield* ends(restore(scene, record.id, { keepStopped: false }), "done");
      const checks = yield* Ref.get(scene.script.checkJobs);
      assert.lengthOf(checks, 1);
      assert.deepInclude(checks[0], { source: "upload", archive: "/in/restore.archive" });
      // The check runs as the volume's owner and sees nothing but the archive.
      const [checker] = yield* workersOf("check");
      assert.deepInclude(checker?.user, { uid: 1000, gid: 1000 });
      assert.deepStrictEqual(
        Arr.map(checker?.mounts ?? [], ({ target, readOnly }) => [target, readOnly]),
        [["/in", true]],
      );
      const [job] = yield* Ref.get(scene.script.restoreJobs);
      assert.deepInclude(job, {
        source: "upload",
        sha256: sha256Hex(ARCHIVE),
        // The worker leaves what alloco manages out of what it lands.
        exclude: ["eula.txt"],
      });
      yield* expectValue(statesOf([writer]), ["running"]);
      const now = yield* Clock.currentTimeMillis;
      const expired =
        yield* TestAccess.select`SELECT expires_at <= ${now} FROM backup WHERE id = ${record.id}`;
      assert.deepStrictEqual(expired, [[1]], "a restored upload expires");
      yield* expectValue(
        TestAccess.select`SELECT DISTINCT verb FROM history_entry WHERE verb LIKE 'volume.%'`,
        [["volume.import"]],
      );
      yield* backups.settle;
      yield* expectValue(uploads, []);
    }),
  );

  it.effect("refuses an archive larger than the volume, early or as it arrives", () =>
    onNode(function* (scene) {
      const declared = yield* Effect.flip(
        uploading(scene, { declaredBytes: 80 * MiB, body: Stream.die("never read") }),
      );
      assert.strictEqual(declared._tag, "UploadTooLarge");
      // A body longer than it said is cut where it says.
      const lied = yield* Effect.flip(uploading(scene, { declaredBytes: 4 }));
      assert.strictEqual(lied._tag, "UploadTooLarge");
      yield* refuses(uploading(scene, { declaredBytes: 64 }), {
        _tag: "Conflict",
        code: "upload_rejected",
      });
      yield* refuses(uploading(scene, { declaredBytes: undefined }), {
        _tag: "Invalid",
        code: "length_required",
      });
      yield* expectValue(uploads, []);
      yield* expectValue(storedOf(scene), []);
    }),
  );

  it.effect("takes one upload per volume at a time, and keeps nothing of a broken one", () =>
    onNode(function* (scene) {
      const gate = yield* Deferred.make<void>();
      const slow = yield* uploading(scene, {
        body: Stream.concat(Stream.fromEffectDrain(Deferred.await(gate)), bodyOf(ARCHIVE)),
      }).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      yield* expectValue(uploads, [["running", null, ARCHIVE.byteLength, 1, 1]]);
      yield* refuses(uploading(scene), { _tag: "Conflict", code: "upload_in_progress" });
      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.join(slow);

      const broken = yield* uploading(scene, {
        body: Stream.fail(Conflict.make({ code: "upload_rejected", detail: "cut" })),
      }).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(broken));
      yield* expectValue(uploads, [["done", "tar", ARCHIVE.byteLength, 1, 1]]);
      const stored = yield* storedOf(scene);
      assert.lengthOf(stored, 1);
    }),
  );

  it.effect("holds on the node's disk what has yet to arrive, until the upload ends", () =>
    onNode(function* (scene, backups) {
      const other = yield* addVolume(scene, "nether");
      const halfSent = yield* Deferred.make<void>();
      const size = ARCHIVE.byteLength;
      yield* setFree(scene.backupsDir, size * 2);
      const sending = yield* uploading(scene, {
        declaredBytes: size * 2,
        body: Stream.concat(
          bodyOf(ARCHIVE),
          Stream.concat(
            Stream.fromEffectDrain(Deferred.succeed(halfSent, undefined)),
            Stream.never,
          ),
        ),
      }).pipe(Effect.forkChild);
      yield* Deferred.await(halfSent);
      const second = backups.upload(scene.admin, other, {
        declaredBytes: size,
        body: bodyOf(ARCHIVE),
      });
      yield* setFree(scene.backupsDir, size * 2 - 1);
      yield* refuses(second, { _tag: "Conflict", code: "node_disk_full" });
      // The half that arrived is no longer free, so it is not held as well.
      yield* setFree(scene.backupsDir, size * 2);
      yield* second;
      yield* setFree(scene.backupsDir, size);
      yield* Fiber.interrupt(sending);
      yield* second;
    }),
  );

  it.effect("keeps nothing of an upload whose sender hangs up before it is whole", () =>
    onNode(function* (scene) {
      const halfSent = yield* Deferred.make<void>();
      const sending = yield* uploading(scene, {
        declaredBytes: ARCHIVE.byteLength * 2,
        body: Stream.concat(
          bodyOf(ARCHIVE),
          Stream.concat(
            Stream.fromEffectDrain(Deferred.succeed(halfSent, undefined)),
            Stream.never,
          ),
        ),
      }).pipe(Effect.forkChild);
      yield* Deferred.await(halfSent);
      yield* expectValue(uploads, [["running", null, ARCHIVE.byteLength * 2, 1, 1]]);
      yield* Fiber.interrupt(sending);
      yield* expectValue(uploads, []);
      yield* expectValue(storedOf(scene), []);
    }),
  );

  it.effect("keeps a whole archive whose sender hangs up as it is recorded", () =>
    onNode(function* (scene) {
      const failpoints = yield* FailpointsControl;
      const held = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      const sent = yield* Deferred.make<void>();
      const sending = yield* uploading(scene, {
        body: Stream.concat(bodyOf(ARCHIVE), Stream.fromEffectDrain(Deferred.await(sent))),
      }).pipe(Effect.forkChild);
      yield* uploads.pipe(
        Effect.tap(() => Effect.yieldNow),
        Effect.repeat({ until: (rows) => rows.length === 1 }),
      );
      yield* settle;
      // The next commit records it as done, then holds before its sender hears so.
      yield* failpoints.holdOn(
        "afterCommit",
        sending.id,
        Effect.andThen(Deferred.succeed(held, undefined), Deferred.await(gate)),
      );
      yield* Deferred.succeed(sent, undefined);
      yield* Deferred.await(held);
      const hangingUp = yield* Effect.forkChild(Fiber.interrupt(sending));
      yield* Effect.yieldNow;
      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.join(hangingUp);
      yield* expectValue(uploads, [["done", "tar", ARCHIVE.byteLength, 1, 1]]);
      yield* expectValue(Effect.map(storedOf(scene), Arr.length), 1);
    }),
  );

  it.effect("frees the volume when an upload is cancelled as its arrival is recorded", () =>
    onNode(function* (scene) {
      const failpoints = yield* FailpointsControl;
      const held = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      const sending = yield* uploading(scene, { body: Stream.never }).pipe(Effect.forkChild);
      // The arrival commits, then holds before its sender hears so.
      yield* failpoints.holdOn(
        "afterCommit",
        sending.id,
        Effect.andThen(Deferred.succeed(held, undefined), Deferred.await(gate)),
      );
      yield* Deferred.await(held);
      yield* expectValue(uploads, [["running", null, ARCHIVE.byteLength, 1, 1]]);
      const cancelling = yield* Effect.forkChild(Fiber.interrupt(sending));
      yield* Effect.yieldNow;
      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.join(cancelling);
      yield* expectValue(uploads, []);
      const next = yield* uploading(scene);
      assert.strictEqual(next.state, "done");
    }),
  );

  it.effect("records which actor sent an upload, telling a person's tokens apart", () =>
    onNode(function* (scene) {
      const agent = yield* TestAccess.agent(scene.admin, [
        { scope: Access.orgScope(scene.org), roleId: Access.OWNER_ROLE_ID },
      ]);
      const sent = yield* uploading(scene, { as: agent });
      const senders =
        yield* TestAccess.select`SELECT uploaded_by FROM backup WHERE id = ${sent.id}`;
      assert.deepStrictEqual(senders, [[`token:${agent.id}`]]);
    }),
  );

  it.effect("keeps a volume's latest upload, and drops one a crash left arriving", () =>
    onNode(function* (scene, backups) {
      const first = yield* uploading(scene);
      const second = yield* uploading(scene);
      yield* backups.settle;
      const kept = yield* TestAccess.select`SELECT id FROM backup WHERE kind = 'uploaded'`;
      assert.deepStrictEqual(kept, [[second.id]], `${first.id} is replaced`);

      const now = yield* Clock.currentTimeMillis;
      yield* write`
        UPDATE backup SET state = 'running', sha256 = NULL, format = NULL, finished_at = NULL,
          expires_at = ${now + 1}
        WHERE id = ${second.id}
      `;
      yield* Layer.build(
        backupsLayer({
          workerImage: WORKER,
          volumesDir: scene.volumesDir,
          backupsDir: scene.backupsDir,
        }),
      );
      yield* expectValue(uploads, []);
      yield* expectValue(storedOf(scene), []);
    }),
  );
});
