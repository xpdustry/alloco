/**
 * A backup's snapshot: where files clone (XFS, as alloco's volumes have; tagged `root` for the
 * loop mount), `backup` clones the volume and `pack` archives it later, byte for byte the archive
 * a direct backup writes, whatever the volume's writers did since. Where they cannot (tmpfs), the
 * backup archives directly.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import { assert, describe, it, onTestFinished } from "@effect/vitest";

import { put, scratch } from "./TestTrees.ts";
import { backup, pack } from "./VolumeArchiveJobs.ts";
import type { BackupJob } from "./WorkerJobs.ts";

const has = (tool: string) =>
  NodeChildProcess.spawnSync("sh", ["-c", `command -v ${tool}`]).status === 0;

const sh = (command: string, ...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync(command, args, { encoding: "utf8" });

/** A volume with every kind of entry a backup keeps, in `root`. */
const volumeIn = (root: string) => {
  const volume = NodePath.join(root, "v");
  put(volume, "db/ibdata1", Buffer.alloc(3 * 1024 * 1024, 7));
  put(volume, "db/table.ibd", "table");
  put(volume, "empty.log", "");
  NodeFS.mkdirSync(NodePath.join(volume, "empty"), { mode: 0o750 });
  NodeFS.linkSync(NodePath.join(volume, "db/table.ibd"), NodePath.join(volume, "table.bak"));
  NodeFS.symlinkSync("db/ibdata1", NodePath.join(volume, "current"));
  NodeChildProcess.execFileSync("mkfifo", ["-m", "620", NodePath.join(volume, "pipe")]);
  NodeFS.chmodSync(NodePath.join(volume, "db/table.ibd"), 0o400);
  return volume;
};

const jobOf = (volume: string, archive: string, snapshot: string | null): BackupJob => ({
  volume,
  archive,
  exclude: [],
  leaveOut: [],
  maxBytes: null,
  maxReadBytes: null,
  snapshot,
});

const tarOf = (archive: string) => NodeZlib.zstdDecompressSync(NodeFS.readFileSync(archive));

/** A scratch directory on tmpfs, which never clones. */
const onTmpfs = () => {
  const dir = NodeFS.mkdtempSync("/dev/shm/alloco-snapshot-");
  onTestFinished(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

describe("Backup snapshots", () => {
  it("archives directly where files cannot clone, leaving no snapshot", async () => {
    const root = onTmpfs();
    const volume = volumeIn(root);
    const direct = NodePath.join(root, "direct.tar.zst");
    await backup(jobOf(volume, direct, null));
    const archive = NodePath.join(root, "archive.tar.zst");
    const snapshot = NodePath.join(root, "snapshot");
    const fields = await backup(jobOf(volume, archive, snapshot));
    assert.isFalse(fields.snapshotted);
    assert.isFalse(NodeFS.existsSync(snapshot));
    assert.deepStrictEqual(tarOf(archive), tarOf(direct));
  });

  it("refuses to pack a snapshot that lost its end or a clone it took", async () => {
    const root = scratch();
    const snapshot = NodePath.join(root, "snapshot");
    const line = (name: string, size: number, clone: number | null) =>
      JSON.stringify({
        name,
        kind: "regular file",
        mode: 0o644,
        uid: 0,
        gid: 0,
        size,
        link: "",
        mtime: 0,
        clone,
      });
    const dir = JSON.stringify({
      name: "",
      kind: "directory",
      mode: 0o755,
      uid: 0,
      gid: 0,
      size: 0,
      link: "",
      mtime: 0,
      clone: null,
    });
    const packed = (entries: string) => {
      put(snapshot, "entries.jsonl", entries);
      put(snapshot, "0", "data");
      const archive = NodePath.join(root, "archive.tar.zst");
      return pack({ snapshot, archive, maxBytes: null }).then(
        () => "",
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      );
    };
    assert.strictEqual(await packed(`${dir}\n${line("a", 4, 0)}\n{"end":2}\n`), "");
    // Entries span more than one read of the list, some split mid-name (`é` is two bytes).
    const many = Array.from({ length: 20_000 }, (_, index) => line(`é${index}`, 0, null));
    const long = `${dir}\n${many.join("\n")}\n${line("a", 4, 0)}\n{"end":20002}\n`;
    assert.strictEqual(await packed(long), "");
    assert.include(await packed(`${dir}\n${line("a", 4, 0)}\n`), "incomplete");
    assert.include(await packed(`${dir}\n${line("a", 4, 0)}\n{"end":3}\n`), "incomplete");
    assert.include(await packed(`${dir}\n${line("a", 5, 0)}\n{"end":2}\n`), "the snapshot of a");
    assert.isFalse(NodeFS.existsSync(NodePath.join(root, "archive.tar.zst")));
  });
});

describe.skipIf(!has("mkfs.xfs") || !has("xfs_quota"))(
  "Backup snapshots on XFS",
  { tags: ["root"] },
  () => {
    it("archives the volume as it was when cloned, whatever changed since, charging its project nothing", async () => {
      const dir = scratch();
      const image = NodePath.join(dir, "xfs.img");
      const mount = NodePath.join(dir, "mnt");
      NodeFS.mkdirSync(mount);
      sh("truncate", "-s", "320M", image);
      sh("mkfs.xfs", "-q", image);
      sh("mount", "-o", "loop,prjquota", image, mount);
      onTestFinished(() => {
        sh("umount", mount);
      });
      const volume = volumeIn(mount);
      sh("xfs_quota", "-x", "-c", `project -s -p ${volume} 42`, mount);
      const used = () => {
        sh("sync", "-f", mount);
        const report = sh("xfs_quota", "-x", "-c", "report -p -N -b", mount);
        const line = report.split("\n").find((row) => row.trim().startsWith("#42 "));
        return Number(line?.trim().split(/\s+/u)[1] ?? "0");
      };
      const scratchDir = NodePath.join(mount, ".scratch");
      NodeFS.mkdirSync(scratchDir);
      const direct = NodePath.join(scratchDir, "direct.tar.zst");
      await backup(jobOf(volume, direct, null));

      const charged = used();
      const archive = NodePath.join(scratchDir, "archive.tar.zst");
      const snapshot = NodePath.join(scratchDir, "snapshot");
      const fields = await backup(jobOf(volume, archive, snapshot));
      assert.isTrue(fields.snapshotted);
      assert.isFalse(NodeFS.existsSync(archive));
      assert.strictEqual(used(), charged);
      // The writers resume: they rewrite, grow, remove and add.
      NodeFS.writeFileSync(NodePath.join(volume, "db/ibdata1"), Buffer.alloc(4 * 1024 * 1024, 9));
      NodeFS.rmSync(NodePath.join(volume, "current"));
      put(volume, "db/new.ibd", "new");

      await pack({ snapshot, archive, maxBytes: null });
      assert.deepStrictEqual(tarOf(archive), tarOf(direct));
    });
  },
);
