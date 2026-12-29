import { Access, Ids } from "@alloco/contract";
import * as LockOrder from "@alloco/core/locks/LockOrder.ts";
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import { assert, layer } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import * as TestAccess from "#access/TestAccess.ts";
import * as TestStore from "#store/TestStore.ts";

import { reserveOf } from "../DiskRoom.ts";
import * as TestFiles from "../TestFiles.ts";
import { Volumes } from "../Volumes.ts";

const { gives, MiB, refuses, VOLUMES } = TestFiles;
const { refusal } = TestAccess;
const bytesOf = (text: string) => new TextEncoder().encode(text);

const CHUNK = 8;

const onNode = <A, E, R>(test: (scene: TestFiles.Scene) => Effect.Effect<A, E, R>) =>
  TestFiles.onNode(test, { uploadChunkBytes: CHUNK });

const uploads = TestAccess.select`SELECT id FROM upload ORDER BY id`;

const partsOf = (id: Ids.UploadId) => `${VOLUMES}/.uploads/${id}`;

/** An upload of `text`, all of it sent. */
const sent = Effect.fn("sent")(function* (
  { admin, unit }: TestFiles.Scene,
  path: string,
  text: string,
  base?: { readonly createOnly: true },
) {
  const files = yield* TestFiles.settling;
  const bytes = bytesOf(text);
  const upload = yield* files.createUpload(admin, unit, path, bytes.length, base);
  for (let at = 0; at < bytes.length; at += CHUNK) {
    yield* files.appendChunk(admin, upload.id, at, bytes.subarray(at, at + CHUNK));
  }
  return upload.id;
});

layer(TestStore.platform, { buildPerTest: true })("Uploads", (it) => {
  it.effect("take each part at its own offset only, and land once whole", () =>
    onNode(({ admin, directory, unit }) =>
      Effect.gen(function* () {
        const files = yield* TestFiles.settling;
        const { id } = yield* files.createUpload(admin, unit, "/data/world.zip", CHUNK + 3);
        const send = (offset: number, text: string) =>
          files.appendChunk(admin, id, offset, bytesOf(text));

        yield* refuses(send(0, "short"), {
          detail: "Send 8 bytes per chunk, or the remaining bytes for the final chunk",
        });
        const { offset } = yield* send(0, "01234567");
        assert.strictEqual(offset, CHUNK);
        yield* refuses(send(0, "01234567"), { detail: "Resume the upload at byte 8" });
        yield* refuses(send(8, "89ab"), {
          detail: "Chunk exceeds the declared upload size of 11 bytes",
        });
        yield* refuses(files.completeUpload(admin, id), { detail: "3 bytes are still missing" });
        yield* send(8, "89a");
        yield* files.completeUpload(admin, id);
        yield* gives(TestFiles.textAt(`${directory}/world.zip`), "0123456789a");
        yield* gives(TestFiles.textAt(partsOf(id)), undefined);
        yield* gives(refusal(files.completeUpload(admin, id)), "NotFound");

        const empty = yield* files.createUpload(admin, unit, "/data/empty", 0);
        yield* files.completeUpload(admin, empty.id);
        yield* gives(TestFiles.textAt(`${directory}/empty`), "");
      }),
    ),
  );

  it.effect("keep only the accepted one of two parts sent at once", () =>
    onNode(({ admin, directory, unit }) =>
      Effect.gen(function* () {
        const files = yield* TestFiles.settling;
        const host = yield* FakeHostControl;
        const { id } = yield* files.createUpload(admin, unit, "/data/race", 5);
        const append = (text: string) =>
          Effect.exit(files.appendChunk(admin, id, 0, bytesOf(text)));
        const rival =
          yield* Deferred.make<Fiber.Fiber<Effect.Success<ReturnType<typeof append>>>>();
        yield* host.interceptOnce(
          "writeFileAt",
          `${partsOf(id)}/part-0`,
          Effect.gen(function* () {
            const fiber = yield* append("22222").pipe(LockOrder.detached, Effect.forkDetach);
            yield* Deferred.succeed(rival, fiber);
            yield* Effect.repeat(Effect.yieldNow, { times: 50 });
          }),
        );
        const first = yield* append("11111");
        const second = yield* Effect.flatMap(Deferred.await(rival), Fiber.join);
        assert.notStrictEqual(Exit.isSuccess(first), Exit.isSuccess(second));
        yield* files.completeUpload(admin, id);
        const won = Exit.isSuccess(first) ? "11111" : "22222";
        yield* gives(TestFiles.textAt(`${directory}/race`), won);
      }),
    ),
  );

  it.effect("leave the old file whole when a part is missing or damaged", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const files = yield* TestFiles.settling;
        const host = yield* FakeHostControl;
        const { admin, directory, unit } = scene;
        yield* files.writeFile(admin, unit, "/data/world.zip", bytesOf("old"));
        const id = yield* sent(scene, "/data/world.zip", "0123456789a");
        const damages = [
          host.removeEntry(`${partsOf(id)}/part-1`),
          host.addFile(`${partsOf(id)}/part-1`, bytesOf("89")),
          host.addFile(`${partsOf(id)}/part-0`, bytesOf("012345678")),
        ];
        for (const damage of damages) {
          yield* damage;
          const refused = yield* Effect.flip(files.completeUpload(admin, id));
          assert.strictEqual(TestFiles.endedWith(refused), "upload_rejected");
          assert.include(refused.message, "is missing or incomplete");
        }
        yield* gives(TestFiles.textAt(`${directory}/world.zip`), "old");
      }),
    ),
  );

  it.effect("are refused by a full volume or a changed file, and may be tried again", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const files = yield* TestFiles.settling;
        const host = yield* FakeHostControl;
        const { admin, directory, volume } = scene;
        const id = yield* sent(scene, "/data/new", "new", { createOnly: true });
        const ending = Effect.map(
          Effect.flip(files.completeUpload(admin, id)),
          TestFiles.endedWith,
        );
        yield* TestFiles.setUsage(directory, { bytesUsed: volume.capBytes, inodesUsed: 5 });
        yield* gives(ending, "disk_limit_exceeded");
        yield* TestFiles.setUsage(directory, { bytesUsed: 0, inodesUsed: 5 });
        yield* host.failWrites(directory, "EDQUOT");
        yield* gives(ending, "disk_limit_exceeded");
        yield* host.failWrites(directory, undefined);
        yield* host.addFile(`${directory}/new`, bytesOf("another"));
        yield* gives(ending, "already_exists");
        yield* host.removeEntry(`${directory}/new`);
        yield* files.completeUpload(admin, id);
        yield* gives(TestFiles.textAt(`${directory}/new`), "new");
      }),
    ),
  );

  it.effect("are refused once their path is in another volume", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const files = yield* TestFiles.settling;
        const volumes = yield* Volumes;
        const { admin, directory, project, unit, volume } = scene;
        const id = yield* sent(scene, "/data/up", "abc");
        const other = yield* volumes.create(admin, project, {
          name: "other",
          capBytes: MiB,
          ownerUid: 1000,
          ownerGid: 1000,
        });
        yield* TestFiles.tamper(
          (sql) => sql`
            UPDATE volume_allocation SET preparation_json = (
              SELECT preparation_json FROM volume_allocation WHERE volume_id = ${volume.id}
            ) WHERE volume_id = ${other.id}
          `,
        );
        yield* TestFiles.tamper(
          (sql) => sql`UPDATE mount SET volume_id = ${other.id} WHERE unit_id = ${unit}`,
        );
        yield* refuses(files.completeUpload(admin, id), {
          _tag: "FilesPathRefused",
          reason: "the path now lands in another volume",
        });
        // Nor does it hold room in the volume it began in.
        yield* TestFiles.tamper(
          (sql) => sql`
            INSERT INTO mount (unit_id, volume_id, target) VALUES (${unit}, ${volume.id}, '/old')
          `,
        );
        yield* TestFiles.setUsage(directory, { bytesUsed: volume.capBytes - 2, inodesUsed: 5 });
        yield* files.writeFile(admin, unit, "/old/file", new Uint8Array(2));
      }),
    ),
  );

  it.effect("take the node's own room, which the parts still to come hold", () =>
    onNode(({ admin, org, unit }) =>
      Effect.gen(function* () {
        const files = yield* TestFiles.settling;
        const host = yield* FakeHostControl;
        const totalBytes = 200 * 1024 * MiB;
        yield* host.setStorage(
          VOLUMES,
          Option.some({
            availableBytes: 10 * MiB + reserveOf(totalBytes),
            totalBytes,
            blockBytes: 4096,
            availableFiles: 10_000,
            totalFiles: 13_000_000,
          }),
        );
        const upload = (name: string, bytes: number, by = admin) =>
          files.createUpload(by, unit, `/data/${name}`, bytes);
        yield* upload("a", 8 * MiB);
        // The admin reads Node Health. An organisation's owner does not.
        yield* refuses(upload("b", 8 * MiB), {
          code: "node_disk_full",
          detail:
            "Not enough disk space for this upload: it needs 8 MiB. 8 GiB is free: running jobs hold 8 MiB, and 8 GiB stays reserved. Free up space on the node and try again.",
        });
        const scope = Access.orgScope(org);
        const lena = yield* TestAccess.join(admin, "lena", scope, Access.OWNER_ROLE_ID);
        yield* refuses(upload("b", 8 * MiB, lena.principal), {
          code: "node_disk_full",
          detail:
            "Not enough disk space for this upload: it needs 8 MiB. Free up space on the node and try again.",
        });
        yield* upload("c", 2 * MiB);
        // Those are gone, though nothing has pruned them yet.
        yield* TestClock.adjust("25 hours");
        yield* upload("b", 8 * MiB);
      }),
    ),
  );

  it.effect("hold the volume's room they need, until they land, end or expire", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const files = yield* TestFiles.settling;
        const host = yield* FakeHostControl;
        const { admin, directory, unit, volume } = scene;
        const { capBytes } = volume;
        const usedAt = (bytesUsed: number) =>
          TestFiles.setUsage(directory, { bytesUsed, inodesUsed: 5 });
        const upload = (name: string, bytes: number) =>
          files.createUpload(admin, unit, `/data/${name}`, bytes);
        const save = (name: string, bytes: number) =>
          files.writeFile(admin, unit, `/data/${name}`, new Uint8Array(bytes));
        const full = { _tag: "FilesOverDiskLimit" };
        yield* usedAt(capBytes - 10);

        const cancelled = yield* upload("a", 6);
        yield* refuses(upload("b", 6), {
          message:
            "world has no room for 6 B more: it uses 64 MiB of 64 MiB, and unfinished uploads hold 6 B. Wait for them, cancel them or raise its limit.",
        });
        yield* refuses(save("b", 5), full);
        yield* refuses(files.mkdir(admin, unit, "/data/folder"), full);
        // Of two uploads to one path, one replaces the other.
        const again = yield* upload("a", 8);
        yield* refuses(upload("b", 3), full);
        yield* files.abortUpload(admin, again.id);
        yield* files.abortUpload(admin, cancelled.id);

        yield* upload("b", 10);
        yield* refuses(save("c", 1), full);
        yield* TestClock.adjust("25 hours");
        yield* save("c", 1);

        const landing = yield* sent(scene, "/data/d", "123456");
        // It has landed, but is not forgotten yet.
        const beside = yield* Deferred.make<string>();
        yield* host.interceptOnce(
          "removeTree",
          partsOf(landing),
          Effect.gen(function* () {
            yield* host.setUsage(directory, { bytesUsed: capBytes - 4, inodesUsed: 6 });
            yield* refuses(upload("e", 5), full);
            yield* upload("e", 4);
            yield* Deferred.succeed(beside, "held once");
          }).pipe(LockOrder.detached, Effect.orDie),
        );
        yield* files.completeUpload(admin, landing);
        yield* gives(Deferred.await(beside), "held once");
      }),
    ),
  );

  it.effect("hold nothing once their server may only read the volume", () =>
    TestFiles.onNode(
      ({ admin, directory, project, unit, volume }) =>
        Effect.gen(function* () {
          const files = yield* TestFiles.settling;
          const proxy = yield* TestAccess.unit(project, "proxy");
          yield* TestFiles.mount(proxy, volume.id, { shareGroupGid: 2000 });
          yield* TestFiles.setUsage(directory, { bytesUsed: volume.capBytes - 10, inodesUsed: 5 });
          yield* files.createUpload(admin, unit, "/data/a", 10);
          const save = files.writeFile(admin, proxy, "/data/b", bytesOf("12345"));
          yield* refuses(save, { _tag: "FilesOverDiskLimit" });
          yield* TestFiles.mountReadOnly(unit);
          yield* save;
        }),
      { shareGroupGid: 2000 },
    ),
  );

  it.effect("hold only what they add to the file they replace", () =>
    onNode(({ admin, directory, unit, volume }) =>
      Effect.gen(function* () {
        const files = yield* TestFiles.settling;
        const host = yield* FakeHostControl;
        const { capBytes } = volume;
        yield* host.addFile(`${directory}/old`, new Uint8Array(6));
        yield* host.addFile(`${directory}/kept`, bytesOf("abc"));
        yield* TestFiles.setUsage(directory, { bytesUsed: capBytes - 10, inodesUsed: 5 });
        yield* files.createUpload(admin, unit, "/data/old", 8);
        yield* files.createUpload(admin, unit, "/data/new", 8);
        yield* refuses(files.writeFile(admin, unit, "/data/more", bytesOf("1")), {
          _tag: "FilesOverDiskLimit",
        });
        // The server fills the volume: a save that does not grow its file still works.
        yield* TestFiles.setUsage(directory, { bytesUsed: capBytes, inodesUsed: 5 });
        yield* files.writeFile(admin, unit, "/data/kept", bytesOf("ABC"));
      }),
    ),
  );

  it.effect("go once idle for a day, and so do parts no upload has", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const files = yield* TestFiles.settling;
        const host = yield* FakeHostControl;
        const { admin, unit } = scene;
        const idle = yield* sent(scene, "/data/idle", "idle");
        const orphan = yield* Ids.make("upl");
        yield* host.addDirectory(partsOf(orphan));
        yield* TestClock.adjust("23 hours");
        const live = yield* files.createUpload(admin, unit, "/data/live", 3);
        yield* gives(files.pruneExpiredUploads, [orphan]);
        yield* TestClock.adjust("2 hours");
        const calls: ReadonlyArray<TestFiles.Call> = [
          files.appendChunk(admin, idle, 0, bytesOf("idle")),
          files.completeUpload(admin, idle),
        ];
        for (const call of calls) {
          yield* gives(refusal(call), "NotFound");
        }
        // Parts that cannot be removed keep their upload for the next time.
        yield* host.interceptOnce(
          "removeTree",
          partsOf(idle),
          Effect.andThen(host.removeEntry(partsOf(idle)), host.addSymlink(partsOf(idle), "/etc")),
        );
        yield* gives(files.pruneExpiredUploads, []);
        const left = yield* uploads;
        assert.lengthOf(left, 2);
        yield* host.removeEntry(partsOf(idle));
        yield* host.failRemovals(partsOf(idle), "EIO");
        yield* gives(files.pruneExpiredUploads, []);
        yield* host.failRemovals(partsOf(idle), undefined);
        yield* gives(files.pruneExpiredUploads, [idle]);
        yield* gives(uploads, [[live.id]]);
      }),
    ),
  );

  it.effect("are not pruned while a part arrives, nor dropped while they land", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const files = yield* TestFiles.settling;
        const host = yield* FakeHostControl;
        const { admin, directory, unit } = scene;
        const { id } = yield* files.createUpload(admin, unit, "/data/slow", 3);
        const part = `${partsOf(id)}/part-0`;
        yield* TestClock.adjust("23 hours");
        const pruning = yield* Deferred.make<Fiber.Fiber<ReadonlyArray<Ids.UploadId>>>();
        yield* host.interceptOnce(
          "writeFileAt",
          part,
          Effect.gen(function* () {
            yield* TestClock.adjust("2 hours");
            const fiber = yield* files.pruneExpiredUploads.pipe(
              Effect.orDie,
              LockOrder.detached,
              Effect.forkDetach,
            );
            yield* Deferred.succeed(pruning, fiber);
            yield* Effect.repeat(Effect.yieldNow, { times: 10 });
          }),
        );
        yield* files.appendChunk(admin, id, 0, bytesOf("abc"));
        const pruned = yield* Effect.flatMap(Deferred.await(pruning), Fiber.join);
        assert.deepStrictEqual(pruned, []);

        const meanwhile = yield* Deferred.make<readonly [string, ReadonlyArray<Ids.UploadId>]>();
        yield* host.interceptOnce(
          "readFile",
          part,
          Effect.gen(function* () {
            const aborted = yield* refusal(files.abortUpload(admin, id));
            yield* TestClock.adjust("25 hours");
            const expired = yield* files.pruneExpiredUploads;
            yield* Deferred.succeed(meanwhile, [aborted, expired] as const);
          }).pipe(LockOrder.detached, Effect.orDie),
        );
        yield* files.completeUpload(admin, id);
        yield* gives(Deferred.await(meanwhile), ["OperationBusy", []]);
        yield* gives(TestFiles.textAt(`${directory}/slow`), "abc");
        yield* gives(uploads, []);
      }),
    ),
  );
});
