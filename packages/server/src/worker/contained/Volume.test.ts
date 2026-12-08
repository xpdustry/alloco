import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeZlib from "node:zlib";

import { assert, describe, it } from "@effect/vitest";

import type { RestoreJob } from "./Jobs.ts";
import { SCRATCH } from "./Leftovers.ts";
import { EXIT_FAILED } from "./Protocol.ts";
import { DiskFull, Refused, Stopped } from "./Refusals.ts";
import { verdictOf } from "./Run.ts";
import { type Member, modeOf, put, scratch, tarOf, tree } from "./TestTrees.ts";
import { backup, RESTORE_TOOLS, restore } from "./Volume.ts";

const ROOM = { bytes: 1 << 30, inodes: null, blockBytes: 4096 };
const uid = NodeProcess.getuid?.() ?? 0;
const gid = NodeProcess.getgid?.() ?? 0;
const STAMP = new Date(Date.UTC(2020, 0, 2, 3, 4, 5));

/** A volume holding what servers make: files, modes, hard links, symlinks, a FIFO. */
const serverVolume = () => {
  const root = NodePath.join(scratch(), "v");
  put(root, "world.dat", "level");
  NodeFS.linkSync(NodePath.join(root, "world.dat"), NodePath.join(root, "world.bak"));
  put(root, "plugins/a.jar", "jar");
  NodeFS.chmodSync(NodePath.join(root, "plugins/a.jar"), 0o4755);
  NodeFS.mkdirSync(NodePath.join(root, "empty"));
  NodeFS.chmodSync(NodePath.join(root, "empty"), 0o750);
  NodeFS.symlinkSync("world.dat", NodePath.join(root, "current"));
  NodeFS.symlinkSync("/usr/local/bin/python3", NodePath.join(root, "python"));
  NodeChildProcess.execFileSync("mkfifo", ["-m", "620", NodePath.join(root, "pipe")]);
  NodeFS.utimesSync(NodePath.join(root, "world.dat"), STAMP, STAMP);
  return root;
};

const backupOf = async (
  volume: string,
  exclude: ReadonlyArray<string> = [],
  leaveOut: ReadonlyArray<string> = [],
) => {
  const archive = NodePath.join(scratch(), "archive.tar");
  const fields = await backup({ volume, archive, exclude, leaveOut, maxBytes: null });
  return { archive, fields };
};

const digestOf = (path: string) =>
  NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(path)).digest("hex");

/** A volume already holding something a refused restore must leave as it is. */
const sentinel = () => {
  const root = NodePath.join(scratch(), "v");
  put(root, "keep/file", "kept");
  return root;
};

const restoreInto = (volume: string, archive: string, extra: Partial<RestoreJob> = {}) =>
  restore(
    { volume, archive, sha256: "", room: ROOM, shared: null, exclude: [], ...extra },
    { ...RESTORE_TOOLS, setfacl: "" },
  );

const archiveOf = async (...members: ReadonlyArray<Member>) => {
  const path = NodePath.join(scratch(), "in.tar");
  NodeFS.writeFileSync(path, await tarOf(...members));
  return path;
};

/** The restore stopped with `deleted` as said, for `reason`. */
const stoppedWith = async (
  restoring: Promise<unknown>,
  deleted: boolean,
  reason: typeof Refused | typeof DiskFull,
) => {
  const error: unknown = await restoring.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  assert.instanceOf(error, Stopped);
  if (!(error instanceof Stopped)) return "";
  assert.strictEqual(error.deleted, deleted);
  const cause: unknown = error.reason;
  assert.instanceOf(cause, reason);
  return cause instanceof reason ? cause.detail : "";
};

describe("Volume", () => {
  it("backs up and restores everything a server makes", async () => {
    const volume = serverVolume();
    const { archive, fields } = await backupOf(volume);
    assert.deepStrictEqual(fields.skipped, { sockets: 0, devices: 0 });
    const target = NodePath.join(scratch(), "v");
    NodeFS.mkdirSync(target);
    await restoreInto(target, archive, { sha256: digestOf(archive) });
    assert.deepStrictEqual(tree(target), tree(volume));
    const a = NodeFS.statSync(NodePath.join(target, "world.dat"));
    const b = NodeFS.statSync(NodePath.join(target, "world.bak"));
    assert.strictEqual(a.ino, b.ino, "the hard link came back as a copy");
    assert.strictEqual(a.mtime.getTime(), STAMP.getTime());
    assert.strictEqual(modeOf(NodePath.join(target, "plugins/a.jar")), 0o755);
    assert.strictEqual(modeOf(NodePath.join(target, "empty")), 0o750);
    assert.strictEqual(modeOf(NodePath.join(target, "pipe")), 0o620);
  });

  it("flushes the volume's filesystem once everything landed, before reporting success", async () => {
    const volume = serverVolume();
    const { archive } = await backupOf(volume);
    const target = NodePath.join(scratch(), "v");
    NodeFS.mkdirSync(target);
    const flushed: Array<{ readonly kind: string; readonly held: unknown }> = [];
    await restore(
      { volume: target, archive, sha256: "", room: ROOM, shared: null, exclude: [] },
      {
        setfacl: "",
        syncfs: (fd) => {
          const stat = NodeFS.fstatSync(fd);
          flushed.push({ kind: stat.isDirectory() ? "directory" : "other", held: tree(target) });
          return RESTORE_TOOLS.syncfs(fd);
        },
      },
    );
    assert.deepStrictEqual(flushed, [{ kind: "directory", held: tree(volume) }]);
  });

  it("fails a restore whose flush fails, saying the volume was already replaced", async () => {
    const volume = serverVolume();
    const { archive } = await backupOf(volume);
    const target = sentinel();
    const EIO = 5;
    const error: unknown = await restore(
      { volume: target, archive, sha256: "", room: ROOM, shared: null, exclude: [] },
      { setfacl: "", syncfs: () => EIO },
    ).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    assert.deepStrictEqual(verdictOf(error), [
      {
        deleted: true,
        status: "failed",
        detail: "the restored volume could not be flushed to disk: i/o error",
      },
      EXIT_FAILED,
    ]);
  });

  it("leaves the files alloco writes out of a backup, a hard link to one kept whole", async () => {
    const volume = serverVolume();
    put(volume, "config/motd.txt", "managed");
    // `world.bak` sorts first: the walk meets the excluded name before its twin `world.dat`.
    const { archive } = await backupOf(volume, ["config/motd.txt", "world.bak", "plugins"]);
    const target = NodePath.join(scratch(), "v");
    NodeFS.mkdirSync(target);
    await restoreInto(target, archive);
    const kept = tree(target);
    assert.isUndefined(kept["config/motd.txt"]);
    assert.strictEqual(kept["config"], "/");
    // Only files: an excluded name that is a folder is the server's.
    assert.strictEqual(kept["plugins/a.jar"], "jar");
    // The other name of an excluded file carries its bytes on its own.
    assert.isUndefined(kept["world.bak"]);
    assert.strictEqual(kept["world.dat"], "level");
  });

  it("backs up a root .alloco like any other path unless told to leave it out", async () => {
    const volume = serverVolume();
    put(volume, ".alloco/settings.json", "{}");
    const { archive } = await backupOf(volume);
    const target = NodePath.join(scratch(), "v");
    NodeFS.mkdirSync(target);
    await restoreInto(target, archive, { sha256: digestOf(archive) });
    assert.strictEqual(tree(target)[".alloco/settings.json"], "{}");
  });

  it("leaves the installer's scratch at the volume's root out of a backup", async () => {
    const volume = serverVolume();
    put(volume, ".alloco/steamcmd/steamcmd.sh", "steam");
    put(volume, ".alloco/tmp/release.download", "half a jar");
    put(volume, ".alloco-notes", "the server's");
    put(volume, "world/.alloco/kept", "the server's");
    const { archive } = await backupOf(volume, [], [SCRATCH]);
    const target = NodePath.join(scratch(), "v");
    NodeFS.mkdirSync(target);
    await restoreInto(target, archive, { sha256: digestOf(archive) });
    const restored = tree(target);
    assert.deepStrictEqual(
      Object.keys(restored).filter((name) => name.startsWith(".alloco/") || name === ".alloco"),
      [],
    );
    assert.strictEqual(restored[".alloco-notes"], "the server's");
    assert.strictEqual(restored["world/.alloco/kept"], "the server's");
    assert.strictEqual(restored["world.dat"], "level");
  });

  it("does not restore what alloco writes, nor a hard link to it, from an older backup", async () => {
    const volume = serverVolume();
    put(volume, "config/motd.txt", "old copy");
    const { archive } = await backupOf(volume);
    const target = NodePath.join(scratch(), "v");
    NodeFS.mkdirSync(target);
    put(target, "config/motd.txt", "current");
    await restoreInto(target, archive, { exclude: ["config/motd.txt", "world.bak"] });
    const restored = tree(target);
    assert.isUndefined(restored["config/motd.txt"]);
    assert.isUndefined(restored["world.dat"]);
    assert.isUndefined(restored["world.bak"]);
    assert.strictEqual(restored["plugins/a.jar"], "jar");
  });

  it("writes a zstd-compressed, ./-prefixed tar with numeric owners that tar itself restores", async () => {
    const { archive } = await backupOf(serverVolume());
    assert.strictEqual(NodeFS.readFileSync(archive).subarray(0, 4).toString("hex"), "28b52ffd");
    const listing = NodeChildProcess.execFileSync("tar", ["--numeric-owner", "-tvf", archive], {
      encoding: "utf8",
    });
    const lines = listing.trim().split("\n");
    assert.lengthOf(lines, 9);
    for (const line of lines) assert.include(line, `${uid}/${gid}`);
    assert.isTrue(lines.every((line) => line.includes(" ./")));
    assert.match(listing, /^prw--w---- .* \.\/pipe$/mu);
    const out = scratch();
    NodeChildProcess.execFileSync("tar", ["-C", out, "-xf", archive]);
    assert.strictEqual(NodeFS.readFileSync(NodePath.join(out, "world.bak"), "utf8"), "level");
  });

  it("restores a backup from before compression, a plain tar, checked against its digest", async () => {
    const volume = serverVolume();
    const { archive } = await backupOf(volume);
    const plain = NodePath.join(scratch(), "legacy.tar");
    NodeFS.writeFileSync(plain, NodeZlib.zstdDecompressSync(NodeFS.readFileSync(archive)));
    const target = sentinel();
    await restoreInto(target, plain, { sha256: digestOf(plain) });
    assert.deepStrictEqual(tree(target), tree(volume));
    const other = sentinel();
    const before = tree(other);
    const detail = await stoppedWith(
      restoreInto(other, plain, { sha256: digestOf(archive) }),
      false,
      Refused,
    );
    assert.strictEqual(detail, "the archive is not the backup that was recorded");
    assert.deepStrictEqual(tree(other), before);
  });

  it("refuses an archive that is neither a tar nor a zstd-compressed one", async () => {
    const plain = await archiveOf({ name: "./" }, { name: "./a", content: "a" });
    const gzipped = NodePath.join(scratch(), "in.tar.gz");
    NodeFS.writeFileSync(gzipped, NodeZlib.gzipSync(NodeFS.readFileSync(plain)));
    const target = sentinel();
    const before = tree(target);
    const detail = await stoppedWith(restoreInto(target, gzipped), false, Refused);
    assert.strictEqual(detail, "the archive is gzip, not a backup's tar or zstd-compressed tar");
    assert.deepStrictEqual(tree(target), before);
  });

  it("keeps symlinks that leave the volume as data, never writing through them", async () => {
    const volume = NodePath.join(scratch(), "v");
    const outside = scratch();
    NodeFS.mkdirSync(NodePath.join(volume, "venv/bin"), { recursive: true });
    NodeFS.symlinkSync("/usr/local/bin/python3", NodePath.join(volume, "venv/bin/python"));
    NodeFS.symlinkSync("../../../../etc", NodePath.join(volume, "venv/up"));
    NodeFS.symlinkSync(outside, NodePath.join(volume, "out"));
    const { archive } = await backupOf(volume);
    await restoreInto(volume, archive);
    assert.deepInclude(tree(volume), {
      "venv/bin/python": "-> /usr/local/bin/python3",
      "venv/up": "-> ../../../../etc",
      out: `-> ${outside}`,
    });
    assert.deepStrictEqual(NodeFS.readdirSync(outside), []);
  });

  it("restores backups GNU tar took: long names, hard links, empty directories", async () => {
    const volume = NodePath.join(scratch(), "v");
    const long = `${"d".repeat(120)}/${"f".repeat(120)}`;
    put(volume, long, "long");
    NodeFS.linkSync(NodePath.join(volume, long), NodePath.join(volume, "hard"));
    NodeFS.mkdirSync(NodePath.join(volume, "empty"));
    NodeFS.symlinkSync("hard", NodePath.join(volume, "soft"));
    const archive = NodePath.join(scratch(), "gnu.tar");
    NodeChildProcess.execFileSync("tar", [
      "-C",
      volume,
      "--numeric-owner",
      "--format=gnu",
      "-cf",
      archive,
      ".",
    ]);
    const target = NodePath.join(scratch(), "v");
    NodeFS.mkdirSync(target);
    await restoreInto(target, archive);
    assert.deepStrictEqual(tree(target), tree(volume));
  });

  it("refuses what cannot fit before deleting anything", async () => {
    const files = Array.from({ length: 700 }, (_, index): Member => ({
      name: `./f${index}`,
      content: "x",
    }));
    const archive = await archiveOf({ name: "./" }, ...files);
    const target = sentinel();
    const detail = await stoppedWith(
      restoreInto(target, archive, {
        room: { bytes: 2 * 1024 * 1024 - 4096, inodes: null, blockBytes: 4096 },
      }),
      false,
      DiskFull,
    );
    assert.include(detail, "bytes");
    const inodes = await stoppedWith(
      restoreInto(target, archive, { room: { ...ROOM, inodes: 699 } }),
      false,
      DiskFull,
    );
    assert.include(inodes, "inodes");
    assert.deepStrictEqual(tree(target), { keep: "/", "keep/file": "kept" });
    await restoreInto(target, archive, { room: { ...ROOM, inodes: 700 } });
    assert.lengthOf(Object.keys(tree(target)), 700);
  });

  it.each<readonly [string, ReadonlyArray<Member>]>([
    ["an absolute name", [{ name: "/etc/cron.d/x", content: "x" }]],
    ["dot-dot", [{ name: "./a/../../x", content: "x" }]],
    [
      "a path through a symlink",
      [
        { name: "./d", type: "symlink", link: "." },
        { name: "./d/x", content: "x" },
      ],
    ],
    [
      "a hard link to a symlink, then overwritten",
      [
        { name: "./s", type: "symlink", link: "/etc/passwd" },
        { name: "./h", type: "link", link: "./s" },
        { name: "./s", content: "xx" },
      ],
    ],
    [
      "a duplicate, big then small",
      [{ name: "./big", content: "b".repeat(8192) }, { name: "./big" }],
    ],
    ["a device", [{ name: "./null", type: "character-device" }]],
    ["a root symlink", [{ name: ".", type: "symlink", link: "/etc" }]],
    [
      "a symlink past PATH_MAX",
      [
        { name: "./", type: "directory" },
        { name: "./s", type: "symlink", link: "a/".repeat(2050) },
      ],
    ],
  ])("refuses %s before deleting anything", async (_name, members) => {
    const target = sentinel();
    await stoppedWith(restoreInto(target, await archiveOf(...members)), false, Refused);
    assert.deepStrictEqual(tree(target), { keep: "/", "keep/file": "kept" });
  });

  it("refuses an archive that is not the recorded backup, or holds nothing", async () => {
    const target = sentinel();
    const archive = await archiveOf({ name: "./a", content: "a" });
    const detail = await stoppedWith(
      restoreInto(target, archive, { sha256: "0".repeat(64) }),
      false,
      Refused,
    );
    assert.include(detail, "not the backup that was recorded");
    const empty = NodePath.join(scratch(), "empty.tar");
    NodeFS.writeFileSync(empty, Buffer.alloc(1024));
    assert.include(await stoppedWith(restoreInto(target, empty), false, Refused), "empty");
    assert.deepStrictEqual(tree(target), { keep: "/", "keep/file": "kept" });
  });

  it("restores an empty volume's backup as an empty volume with the root's mode", async () => {
    const empty = NodePath.join(scratch(), "v");
    NodeFS.mkdirSync(empty, { mode: 0o750 });
    NodeFS.chmodSync(empty, 0o750);
    const { archive, fields } = await backupOf(empty);
    assert.strictEqual(fields.footprint.entries, 0);
    const target = sentinel();
    NodeFS.mkdirSync(NodePath.join(target, "world/region"), { recursive: true });
    await restoreInto(target, archive);
    assert.deepStrictEqual(tree(target), {});
    assert.strictEqual(modeOf(target), 0o750);
  });

  it("replaces the volume whole, read-only directories of its owner included", async () => {
    const target = sentinel();
    put(target, "locked/old", "");
    NodeFS.chmodSync(NodePath.join(target, "locked"), 0o500);
    const archive = await archiveOf(
      { name: "./", type: "directory", mode: 0o750, mtime: STAMP },
      { name: "./new", content: "xxx", mode: 0o640, mtime: STAMP },
    );
    await restoreInto(target, archive);
    assert.deepStrictEqual(tree(target), { new: "xxx" });
    assert.strictEqual(modeOf(target), 0o750);
    assert.strictEqual(NodeFS.statSync(target).mtime.getTime(), STAMP.getTime());
  });

  it("restores a shared volume with its group modes, every entry its owner's", async () => {
    const target = sentinel();
    const archive = await archiveOf(
      { name: "./", type: "directory", mode: 0o700, uid },
      { name: "./d/", type: "directory", mode: 0o700, uid: 0 },
      { name: "./d/f", content: "f", mode: 0o600, uid },
      { name: "./d/s", type: "symlink", link: "f", uid },
      { name: "./d/h", type: "link", link: "./d/f", uid: 2001 },
    );
    await restoreInto(target, archive, { shared: { ownerUid: uid, shareGid: gid } });
    assert.strictEqual(modeOf(NodePath.join(target, "d")), 0o2770);
    assert.strictEqual(modeOf(NodePath.join(target, "d/f")), 0o660);
    assert.strictEqual(NodeFS.statSync(NodePath.join(target, "d/h")).uid, uid);
    assert.deepStrictEqual(tree(target), { d: "/", "d/f": "f", "d/h": "f", "d/s": "-> f" });
  });

  it("removes what the volume held without following its symlinks", async () => {
    const target = sentinel();
    NodeFS.symlinkSync("/etc", NodePath.join(target, "link"));
    const archive = await archiveOf({ name: "./a", content: "a" });
    await restoreInto(target, archive);
    assert.deepStrictEqual(tree(target), { a: "a" });
  });

  it("wipes non-UTF-8 entries already in the volume on restore", async () => {
    const target = sentinel();
    NodeFS.writeFileSync(
      Buffer.concat([Buffer.from(`${target}/`), Buffer.from([0x63, 0x61, 0x66, 0xe9])]),
      "latin1",
    );
    const archive = await archiveOf({ name: "./fresh", content: "ok" });
    await restoreInto(target, archive);
    assert.deepStrictEqual(tree(target), { fresh: "ok" });
  });

  it("stops a backup that outgrows what was measured for it, leaving no archive", async () => {
    const source = NodePath.join(scratch(), "sparse-vol");
    NodeFS.mkdirSync(source, { recursive: true });
    // Incompressible: the archive takes what the file does.
    put(source, "region.mca", NodeCrypto.randomBytes(2 * 1024 * 1024));
    const archive = NodePath.join(scratch(), "archive.tar");
    const failed = await backup({
      volume: source,
      archive,
      exclude: [],
      leaveOut: [],
      maxBytes: 1024 * 1024,
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    assert.instanceOf(failed, Refused);
    assert.strictEqual(
      failed instanceof Refused ? failed.detail : "",
      "The volume outgrew the 1048576 bytes measured for its backup while it was copied. Try the backup again.",
    );
    assert.isFalse(NodeFS.existsSync(archive));
  });

  it("refuses a backup holding a name that is not UTF-8, naming it as `ls -b` does", async () => {
    const source = NodePath.join(scratch(), "latin1-vol");
    put(source, "world/level.dat", "level");
    NodeFS.writeFileSync(
      Buffer.concat([Buffer.from(`${source}/world/`), Buffer.from("caf\xE9.dat", "latin1")]),
      "x",
    );
    const archive = NodePath.join(scratch(), "archive.tar");
    const failed = await backup({
      volume: source,
      archive,
      exclude: [],
      leaveOut: [],
      maxBytes: null,
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    assert.instanceOf(failed, Refused);
    assert.strictEqual(
      failed instanceof Refused ? failed.detail : "",
      "world/caf\\xE9.dat: the name is not UTF-8: rename or remove it",
    );
    assert.isFalse(NodeFS.existsSync(archive));
  });

  it("refuses a backup holding U+FFFD in a name, as its restore would", async () => {
    const source = NodePath.join(scratch(), "fffd-vol");
    put(source, "caf\uFFFD.dat", "x");
    const failed = await backupOf(source).then(
      () => undefined,
      (error: unknown) => error,
    );
    assert.instanceOf(failed, Refused);
    assert.include(failed instanceof Refused ? failed.detail : "", "not UTF-8");
  });

  it("refuses a backup symlink whose target is not UTF-8", async () => {
    const source = NodePath.join(scratch(), "bad-link-vol");
    NodeFS.mkdirSync(source);
    NodeFS.symlinkSync(Buffer.from([0x63, 0x61, 0x66, 0xe9]), NodePath.join(source, "link"));
    const failed = await backupOf(source).then(
      () => undefined,
      (error: unknown) => error,
    );
    assert.instanceOf(failed, Refused);
    assert.include(failed instanceof Refused ? failed.detail : "", "not UTF-8");
  });
});
