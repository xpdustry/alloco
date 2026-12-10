/**
 * The rules every Files write keeps, each over the cases that tell it apart: who the host sees
 * owning what lands, what a kernel quota refusal is reported as, and when an upload still
 * takes a chunk or a completion.
 */
import { FileMode } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import * as TestAccess from "#access/TestAccess.ts";
import { FakeHostControl } from "#host/FakeHost.ts";
import { Host } from "#host/Host.ts";
import { hostGid, hostUid } from "#host/Ownership.ts";
import * as ProjectQuota from "#host/ProjectQuota.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import * as TestStore from "#store/TestStore.ts";

import * as Files from "./Files.ts";
import { UPLOAD_CHUNK_BYTES } from "./files/UploadChunks.ts";
import { mountReadOnly, onNode, type NodeOptions } from "./TestFiles.ts";

const encoder = new TextEncoder();

const usage = Effect.fn("FilesRules.usage")(function* (
  directory: string,
  bytesUsed: number,
  inodesUsed: number,
) {
  const host = yield* FakeHostControl;
  yield* host.setUsage(directory, { bytesUsed, inodesUsed });
  yield* Effect.flatMap(Host, (live) => live.invalidateDiskUsageCache(directory));
});

layer(TestStore.platform, { buildPerTest: true })("Files rules", (it) => {
  const owners: ReadonlyArray<{
    readonly name: string;
    readonly options: NodeOptions;
    readonly uid: number;
    readonly gid: number;
    readonly file: number;
    readonly directory: number;
  }> = [
    {
      name: "an exclusive volume",
      options: {},
      uid: 1000,
      gid: 1000,
      file: 0o644,
      directory: 0o755,
    },
    {
      name: "a shared volume",
      options: { shareGroupGid: 2000 },
      uid: 1000,
      gid: 2000,
      file: 0o664,
      directory: 0o2775,
    },
    {
      name: "a remapped node",
      options: { usernsRemapOffset: 100_000 },
      uid: 101_000,
      gid: 101_000,
      file: 0o644,
      directory: 0o755,
    },
  ];

  it.effect.each(owners)("writes into $name as the host sees its owner", (row) =>
    onNode(
      ({ admin, unit, directory }) =>
        Effect.gen(function* () {
          const files = yield* Files.Files;
          const host = yield* FakeHostControl;
          yield* files.writeFile(admin, unit, "/data/a.txt", encoder.encode("a"));
          yield* files.mkdir(admin, unit, "/data/world/region");
          const upload = yield* files.createUpload(admin, unit, "/data/up.bin", 1);
          yield* files.appendChunk(admin, upload.id, 0, encoder.encode("u"));
          const landing = yield* files.completeUpload(admin, upload.id);
          yield* Effect.flatMap(OperationRunner, (runner) => runner.awaitOperation(landing));
          const owned = { uid: hostUid(row.uid), gid: hostGid(row.gid) };
          for (const path of ["a.txt", "up.bin"]) {
            const written = yield* host.entry(`${directory}/${path}`);
            assert.deepInclude(written, {
              type: "file",
              ...owned,
              mode: FileMode.fromStat(row.file),
            });
          }
          for (const path of ["world", "world/region"]) {
            const made = yield* host.entry(`${directory}/${path}`);
            assert.deepInclude(made, { type: "directory", ...owned });
            assert.strictEqual(made?.type === "directory" ? Number(made.mode) : -1, row.directory);
          }
        }),
      row.options,
    ),
  );

  it.effect("reports a quota refusal at the inode cap as the inodes running out", () =>
    onNode(({ admin, unit, volume, directory }) =>
      Effect.gen(function* () {
        const files = yield* Files.Files;
        yield* files.writeFile(admin, unit, "/data/a.txt", encoder.encode("a"));
        const host = yield* FakeHostControl;
        yield* usage(directory, MiBs(1), ProjectQuota.inodeCapOf(volume.capBytes));
        yield* host.failWrites(directory, "EDQUOT");
        // An overwrite needs no new inode, so only the kernel says no.
        const refused = yield* Effect.flip(
          files.writeFile(admin, unit, "/data/a.txt", encoder.encode("b")),
        );
        assert.deepInclude(refused, { _tag: "FilesOverDiskLimit", resource: "inodes" });
      }),
    ),
  );

  it.effect("refuses an upload idle past its expiry, pruned or not", () =>
    onNode(({ admin, unit }) =>
      Effect.gen(function* () {
        const files = yield* Files.Files;
        const upload = yield* files.createUpload(admin, unit, "/data/idle.bin", 1);
        yield* TestClock.adjust("25 hours");
        const refused = yield* Effect.all(
          [
            TestAccess.refusal(files.appendChunk(admin, upload.id, 0, encoder.encode("u"))),
            TestAccess.refusal(files.completeUpload(admin, upload.id)),
            TestAccess.refusal(files.abortUpload(admin, upload.id)),
          ],
          { concurrency: 1 },
        );
        assert.deepStrictEqual(refused, ["NotFound", "NotFound", "NotFound"]);
      }),
    ),
  );

  it.effect("refuses an upload's chunk and completion once its mount is read-only", () =>
    onNode(({ admin, unit, directory }) =>
      Effect.gen(function* () {
        const files = yield* Files.Files;
        const upload = yield* files.createUpload(admin, unit, "/data/up.bin", 1);
        const landed = yield* files.createUpload(admin, unit, "/data/landed.bin", 1);
        yield* files.appendChunk(admin, landed.id, 0, encoder.encode("a"));
        yield* mountReadOnly(unit);
        const refused = yield* Effect.all(
          [
            TestAccess.refusal(files.appendChunk(admin, upload.id, 0, encoder.encode("b"))),
            TestAccess.refusal(files.completeUpload(admin, landed.id)),
          ],
          { concurrency: 1 },
        );
        assert.deepStrictEqual(refused, ["FilesPathRefused", "FilesPathRefused"]);
        const host = yield* FakeHostControl;
        const left = yield* host.entry(`${directory}/landed.bin`);
        assert.isUndefined(left);
      }),
    ),
  );

  it.effect("lands a chunk only while the volume still has room for the whole upload", () =>
    onNode(({ admin, unit, volume, directory }) =>
      Effect.gen(function* () {
        const files = yield* Files.Files;
        const upload = yield* files.createUpload(
          admin,
          unit,
          "/data/up.bin",
          UPLOAD_CHUNK_BYTES + 5,
        );
        // Room for the first chunk alone, not for all of it.
        yield* usage(directory, volume.capBytes - UPLOAD_CHUNK_BYTES - 2, 5);
        const refused = yield* TestAccess.refusal(
          files.appendChunk(admin, upload.id, 0, new Uint8Array(UPLOAD_CHUNK_BYTES)),
        );
        assert.strictEqual(refused, "FilesOverDiskLimit");
      }),
    ),
  );
});

const MiBs = (count: number) => count * 1024 * 1024;
