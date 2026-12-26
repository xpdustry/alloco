/**
 * A whole volume through a backup and back, on a real filesystem: the contained worker's archive,
 * stored in and read back from each kind of destination, restored into an empty volume, compared
 * entry by entry with its source: type, mode, size, contents, link targets, which names share an
 * inode, and times to the second. Owners are compared in the `root` row.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeZlib from "node:zlib";

import * as Client from "@alloco/core/http/HttpClientConfig.ts";
import { put, scratch } from "@alloco/worker/TestTrees.ts";
import { backup, RESTORE_TOOLS, restore } from "@alloco/worker/VolumeArchiveJobs.ts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import type { Destination } from "./store/BackupDestination.ts";
import { BackupStore, layerWith } from "./store/BackupStore.ts";
import * as S3Reach from "./store/S3Reach.ts";
import * as TestS3 from "./store/TestS3.ts";

const KiB = 1024;
const SPARSE_BYTES = 256 * KiB;
const ROOM = { bytes: 1 << 30, inodes: null, blockBytes: 4096 };
/** Seconds since the epoch, as `utimes` takes them. */
const STAMP = Date.UTC(2021, 5, 7, 8, 9, 10) / 1000;
const OLDER = Date.UTC(2019, 0, 1) / 1000;

// The stub bucket listens on 127.0.0.1, which production keeps S3 endpoints off.
const store = layerWith(undefined, S3Reach.anywhere).pipe(Layer.provide(Client.layer));

const at = (root: string, rel: string) => NodePath.join(root, rel);

/**
 * Everything a server leaves in a volume: odd modes, empty and read-only directories, hard links
 * across directories, every kind of symlink, a FIFO, unusual names, a multi-block file, a sparse
 * one, and fixed times. With `owners`, entries belong to several (root only).
 */
const sourceTree = (owners: boolean) => {
  const root = at(scratch(), "v");
  put(root, "world/level.dat", NodeCrypto.randomBytes(4096));
  put(root, "world/region/r.0.0.mca", NodeCrypto.randomBytes(256 * KiB));
  put(root, "server.properties", "motd=hi\n");
  put(root, "secrets/token", "s3cr3t");
  NodeFS.chmodSync(at(root, "secrets/token"), 0o600);
  NodeFS.chmodSync(at(root, "secrets"), 0o700);
  put(root, "bin/run.sh", "#!/bin/sh\n");
  NodeFS.chmodSync(at(root, "bin/run.sh"), 0o4755);
  put(root, "bin/group.sh", "#!/bin/sh\n");
  NodeFS.chmodSync(at(root, "bin/group.sh"), 0o2750);
  put(root, "empty.log", "");
  put(root, "name with spaces & ünïcødé.txt", "odd");
  put(root, `${"deep/".repeat(30)}${"l".repeat(150)}.txt`, "long");
  NodeFS.mkdirSync(at(root, "cache/empty/deeper"), { recursive: true });
  NodeFS.mkdirSync(at(root, "shared"), { mode: 0o777 });
  NodeFS.chmodSync(at(root, "shared"), 0o1777);
  NodeFS.mkdirSync(at(root, "setgid"));
  NodeFS.chmodSync(at(root, "setgid"), 0o2775);
  put(root, "frozen/kept", "read-only parent");
  NodeFS.linkSync(at(root, "world/level.dat"), at(root, "level.bak"));
  NodeFS.linkSync(at(root, "world/level.dat"), at(root, "cache/level.copy"));
  NodeFS.symlinkSync("world/level.dat", at(root, "current"));
  NodeFS.symlinkSync("../world", at(root, "cache/world"));
  NodeFS.symlinkSync("/usr/lib/jvm/java/bin/java", at(root, "java"));
  NodeFS.symlinkSync("gone/nowhere", at(root, "dangling"));
  NodeFS.symlinkSync("loop", at(root, "loop"));
  NodeChildProcess.execFileSync("mkfifo", ["-m", "640", at(root, "console.pipe")]);
  const sparse = NodeFS.openSync(at(root, "world/sparse.img"), "w");
  NodeFS.writeSync(sparse, NodeCrypto.randomBytes(4096), 0, 4096, 128 * KiB);
  NodeFS.ftruncateSync(sparse, SPARSE_BYTES);
  NodeFS.closeSync(sparse);
  if (owners) {
    NodeFS.chownSync(at(root, "world/level.dat"), 1000, 1000);
    NodeFS.chownSync(at(root, "secrets"), 1234, 5678);
    NodeFS.chownSync(at(root, "secrets/token"), 1234, 5678);
    NodeFS.lchownSync(at(root, "java"), 4242, 4343);
    NodeFS.chownSync(at(root, "shared"), 65534, 65534);
  }
  for (const rel of ["world/level.dat", "server.properties", "world/region", "cache/empty"]) {
    NodeFS.utimesSync(at(root, rel), STAMP, STAMP);
  }
  NodeFS.lutimesSync(at(root, "current"), OLDER, OLDER);
  NodeFS.chmodSync(at(root, "frozen"), 0o555);
  NodeFS.utimesSync(at(root, "frozen"), OLDER, OLDER);
  return root;
};

interface Seen {
  readonly type: string;
  readonly mode: number;
  readonly size: number;
  readonly contents: string | null;
  readonly link: string | null;
  /** The first name, in walk order, of the inode this entry is a name of. */
  readonly inode: string;
  readonly mtime: number | null;
  readonly owner: string;
}

const typeOf = (stat: NodeFS.BigIntStats) => {
  if (stat.isSymbolicLink()) return "symlink";
  if (stat.isFIFO()) return "fifo";
  return stat.isDirectory() ? "directory" : "file";
};

/** One entry as `lstat` and its contents say, `inode` the first name its inode was seen by. */
const seenAt = (path: string, stat: NodeFS.BigIntStats, inode: string): Seen => {
  const type = typeOf(stat);
  return {
    type,
    mode: Number(stat.mode & 0o7777n),
    size: type === "file" ? Number(stat.size) : 0,
    contents:
      type === "file"
        ? NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(path)).digest("hex")
        : null,
    link: type === "symlink" ? NodeFS.readlinkSync(path) : null,
    inode,
    // A symlink's own time is not one a restore promises.
    mtime: type === "symlink" ? null : Number(stat.mtimeMs),
    owner: `${stat.uid}:${stat.gid}`,
  };
};

/** Every entry below `root` as `lstat` and its contents say, by relative path. */
const snapshot = (root: string) => {
  const seen: Record<string, Seen> = {};
  const inodes = new Map<string, string>();
  const walk = (dir: string, rel: string) => {
    for (const name of NodeFS.readdirSync(dir).toSorted()) {
      const path = NodePath.join(dir, name);
      const child = rel === "" ? name : `${rel}/${name}`;
      const stat = NodeFS.lstatSync(path, { bigint: true });
      const key = `${stat.dev}:${stat.ino}`;
      if (!inodes.has(key)) inodes.set(key, child);
      seen[child] = seenAt(path, stat, inodes.get(key) ?? child);
      if (stat.isDirectory()) walk(path, child);
    }
  };
  walk(root, "");
  return seen;
};

/**
 * What a restore promises of `source`: everything but owners and set-id bits on files, which a
 * restore by the volume's owner drops; owners become the restoring user's.
 */
const promised = (source: Record<string, Seen>, owner: string) =>
  Object.fromEntries(
    Object.entries(source).map(([rel, seen]) => [
      rel,
      {
        ...seen,
        mode: seen.type === "directory" ? seen.mode : seen.mode & 0o1777,
        // Tar keeps whole seconds.
        mtime: seen.mtime === null ? null : Math.floor(seen.mtime / 1000) * 1000,
        owner,
      },
    ]),
  );

/** Through `destination` and back: the archive as the store hands it to a restore. */
const throughStore = Effect.fn("throughStore")(function* (
  destination: Destination,
  archive: string,
  landing: string,
  key: string,
) {
  const backups = yield* BackupStore;
  const body = new Uint8Array(NodeFS.readFileSync(archive));
  const written = yield* backups.put(destination, key, body);
  yield* backups.verify(destination, key, written);
  const fd = NodeFS.openSync(landing, "w", 0o400);
  yield* Stream.runForEach(backups.get(destination, key), (chunk) =>
    Effect.sync(() => NodeFS.writeSync(fd, chunk)),
  ).pipe(Effect.ensuring(Effect.sync(() => NodeFS.closeSync(fd))));
  return written;
});

/** `legacy` stores the archive as backups before compression were: a plain tar. */
const roundTrip = Effect.fn("roundTrip")(function* (
  destination: Destination,
  { owners, legacy }: { readonly owners: boolean; readonly legacy: boolean } = {
    owners: false,
    legacy: false,
  },
) {
  const source = sourceTree(owners);
  const before = snapshot(source);
  const archive = at(scratch(), "archive.tar.zst");
  yield* Effect.promise(() =>
    backup({
      volume: source,
      archive,
      exclude: [],
      leaveOut: [],
      maxBytes: null,
      maxReadBytes: null,
      snapshot: null,
    }),
  );
  if (legacy) {
    NodeFS.writeFileSync(archive, NodeZlib.zstdDecompressSync(NodeFS.readFileSync(archive)));
  }
  const landing = at(scratch(), "restore.archive");
  const key = legacy ? "vol_round/bak_trip.tar" : "vol_round/bak_trip.tar.zst";
  const written = yield* throughStore(destination, archive, landing, key);
  const target = at(scratch(), "v");
  NodeFS.mkdirSync(target);
  yield* Effect.promise(() =>
    restore(
      {
        volume: target,
        archive: landing,
        source: "backup",
        sha256: written.sha256,
        room: ROOM,
        shared: null,
        exclude: [],
      },
      { ...RESTORE_TOOLS, setfacl: "" },
    ),
  );
  const self = `${NodeProcess.getuid?.() ?? 0}:${NodeProcess.getgid?.() ?? 0}`;
  assert.deepStrictEqual(snapshot(target), promised(before, self));
  // Holes come back as written zeros: the same bytes, the space they take is not kept.
  const sparse = NodeFS.statSync(at(target, "world/sparse.img"));
  assert.strictEqual(sparse.size, SPARSE_BYTES);
  return { before, landing, written };
});

/**
 * A tree of several owners, restored into a share group's volume by root: each entry keeps its
 * archived owner (the volume owner's and root's become the owner), every group the share group.
 */
const sharedRoundTrip = Effect.fn("sharedRoundTrip")(function* (destination: Destination) {
  const { before, landing, written } = yield* roundTrip(destination, {
    owners: true,
    legacy: false,
  });
  const shared = at(scratch(), "v");
  NodeFS.mkdirSync(shared);
  yield* Effect.promise(() =>
    restore(
      {
        volume: shared,
        archive: landing,
        source: "backup",
        sha256: written.sha256,
        room: ROOM,
        shared: { ownerUid: 1000, shareGid: 3000 },
        exclude: [],
      },
      { ...RESTORE_TOOLS, setfacl: "" },
    ),
  );
  const owners = Object.fromEntries(
    Object.entries(snapshot(shared)).map(([rel, seen]) => [rel, seen.owner]),
  );
  const expected = Object.fromEntries(
    Object.entries(before).map(([rel, seen]) => {
      const uid = seen.owner.split(":")[0];
      return [rel, `${uid === "0" || uid === "1000" ? 1000 : uid}:3000`];
    }),
  );
  assert.deepStrictEqual(owners, expected);
});

describe("a backup's round trip", () => {
  it.effect("restores a whole tree from a node directory as it was", () =>
    roundTrip({ kind: "local", root: scratch() }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.effect(
    "restores each owner of a tree from a node directory, to the volume's owner or as archived",
    () =>
      sharedRoundTrip({ kind: "local", root: scratch() }).pipe(
        Effect.scoped,
        Effect.provide(store),
      ),
    { tags: ["root"] },
  );

  it.effect(
    "restores each owner of a tree from an S3 bucket, to the volume's owner or as archived",
    () =>
      Effect.flatMap(TestS3.stubServer, (stub) => sharedRoundTrip(TestS3.s3(stub))).pipe(
        Effect.scoped,
        Effect.provide(store),
      ),
    { tags: ["root"] },
  );

  it.effect("restores a whole tree from an S3 bucket as it was", () =>
    Effect.gen(function* () {
      const stub = yield* TestS3.stubServer;
      yield* roundTrip(TestS3.s3(stub));
      const stored = stub.objects.get("node-a/vol_round/bak_trip.tar.zst") ?? new Uint8Array();
      assert.strictEqual(Buffer.from(stored.subarray(0, 4)).toString("hex"), "28b52ffd");
      assert.isBelow(stored.length, 2 * SPARSE_BYTES, "the sparse file's zeros were compressed");
      assert.deepStrictEqual([...stub.uploads.keys()], []);
    }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.effect("restores a backup from before compression, a plain tar, from both kinds", () =>
    Effect.gen(function* () {
      yield* roundTrip({ kind: "local", root: scratch() }, { owners: false, legacy: true });
      const stub = yield* TestS3.stubServer;
      yield* roundTrip(TestS3.s3(stub), { owners: false, legacy: true });
      const stored = stub.objects.get("node-a/vol_round/bak_trip.tar") ?? new Uint8Array();
      assert.isAbove(stored.length, 2 * SPARSE_BYTES, "stored as the plain tar it was");
    }).pipe(Effect.scoped, Effect.provide(store)),
  );
});
