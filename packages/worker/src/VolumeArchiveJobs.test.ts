import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import { assert, describe, it, vi } from "@effect/vitest";

import { SCRATCH } from "./Leftovers.ts";
import { Root } from "./SafeDirectoryTree.ts";
import {
  compressedAs,
  failureOf,
  type Member,
  modeOf,
  put,
  scratch,
  tarOf,
  tree,
  zipOf,
} from "./TestTrees.ts";
import { backup, check, RESTORE_TOOLS, restore } from "./VolumeArchiveJobs.ts";
import type { BackupJob, RestoreJob } from "./WorkerJobs.ts";
import { DiskFull, Refused, Stopped } from "./WorkerRefusals.ts";

const ROOM = { bytes: 1 << 30, inodes: null, blockBytes: 4096 };
const STAMP = new Date(Date.UTC(2020, 0, 2, 3, 4, 5));

/** What servers make: files, modes, hard links, symlinks, a FIFO. */
const serverVolume = () => {
  const root = NodePath.join(scratch(), "v");
  put(root, "world.dat", "level");
  NodeFS.linkSync(NodePath.join(root, "world.dat"), NodePath.join(root, "world.bak"));
  put(root, "plugins/a.jar", "jar");
  NodeFS.chmodSync(NodePath.join(root, "plugins/a.jar"), 0o4755);
  put(root, `${"d".repeat(120)}/${"é".repeat(60)}`, "a name past the plain header");
  NodeFS.mkdirSync(NodePath.join(root, "empty"));
  NodeFS.chmodSync(NodePath.join(root, "empty"), 0o2750);
  NodeFS.symlinkSync("/usr/local/bin/python3", NodePath.join(root, "python"));
  NodeChildProcess.execFileSync("mkfifo", ["-m", "620", NodePath.join(root, "pipe")]);
  NodeFS.utimesSync(NodePath.join(root, "world.dat"), STAMP, STAMP);
  return root;
};

const backupOf = async (volume: string, extra: Partial<BackupJob> = {}) => {
  const archive = NodePath.join(scratch(), "archive.tar");
  await backup({
    volume,
    archive,
    exclude: [],
    leaveOut: [],
    maxBytes: null,
    maxReadBytes: null,
    snapshot: null,
    ...extra,
  });
  return archive;
};

const digestOf = (path: string) =>
  NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(path)).digest("hex");

/** A volume already holding something a refused restore must leave as it is. */
const sentinel = () => {
  const root = NodePath.join(scratch(), "v");
  put(root, "keep/file", "kept");
  return root;
};
const KEPT = { keep: "/", "keep/file": "kept" };

const jobOf = (volume: string, archive: string, extra: Partial<RestoreJob> = {}): RestoreJob => ({
  volume,
  archive,
  source: "backup",
  sha256: "",
  room: ROOM,
  shared: null,
  exclude: [],
  ...extra,
});

const restoreInto = (volume: string, archive: string, extra: Partial<RestoreJob> = {}) =>
  restore(jobOf(volume, archive, extra), { ...RESTORE_TOOLS, setfacl: "" });

const fileOf = (bytes: Buffer) => {
  const path = NodePath.join(scratch(), "in");
  NodeFS.writeFileSync(path, bytes);
  return path;
};

const archiveOf = async (...members: ReadonlyArray<Member>) => fileOf(await tarOf(...members));

type Reason = typeof Refused | typeof DiskFull | ErrorConstructor;

const stoppedWith = async (run: () => unknown, mutated: boolean, reason: Reason) => {
  const error = await failureOf(run);
  if (!(error instanceof Stopped)) throw new Error(`did not stop: ${String(error)}`);
  assert.strictEqual(error.mutated, mutated);
  assert.instanceOf(error.reason, reason);
  return error.message;
};

describe("Volume", () => {
  it("backs up and restores everything a server makes", async () => {
    const volume = serverVolume();
    const archive = await backupOf(volume);
    assert.strictEqual(NodeFS.readFileSync(archive).subarray(0, 4).toString("hex"), "28b52ffd");
    const target = sentinel();
    await restoreInto(target, archive, { sha256: digestOf(archive) });
    assert.deepStrictEqual(tree(target), tree(volume));
    const stat = (name: string) => NodeFS.statSync(NodePath.join(target, name));
    assert.strictEqual(stat("world.dat").ino, stat("world.bak").ino);
    assert.strictEqual(stat("world.dat").mtimeMs, STAMP.getTime());
    assert.strictEqual(modeOf(NodePath.join(target, "plugins/a.jar")), 0o755, "never setuid");
    assert.strictEqual(modeOf(NodePath.join(target, "empty")), 0o2750);
    assert.strictEqual(modeOf(NodePath.join(target, "pipe")), 0o620);
  });

  it("writes what tar restores, and restores what tar wrote", async () => {
    const volume = serverVolume();
    const archive = await backupOf(volume);
    const out = scratch();
    NodeChildProcess.execFileSync("tar", ["-C", out, "-xf", archive]);
    assert.deepStrictEqual(tree(out), tree(volume));
    const gnu = NodePath.join(scratch(), "gnu.tar");
    NodeChildProcess.execFileSync("tar", ["-C", volume, "--format=gnu", "-cf", gnu, "."]);
    const target = sentinel();
    await restoreInto(target, gnu);
    assert.deepStrictEqual(tree(target), tree(volume));
  });

  it("restores a backup from before compression, checked against its digest", async () => {
    const volume = serverVolume();
    const archive = await backupOf(volume);
    const plain = fileOf(NodeZlib.zstdDecompressSync(NodeFS.readFileSync(archive)));
    const target = sentinel();
    const wrong = () => restoreInto(target, plain, { sha256: digestOf(archive) });
    assert.include(await stoppedWith(wrong, false, Refused), "not the backup that was recorded");
    assert.deepStrictEqual(tree(target), KEPT);
    await restoreInto(target, plain, { sha256: digestOf(plain) });
    assert.deepStrictEqual(tree(target), tree(volume));
  });

  it("restores a backup of an empty volume as an empty volume, with the root's mode", async () => {
    const empty = scratch();
    NodeFS.chmodSync(empty, 0o750);
    const target = sentinel();
    await restoreInto(target, await backupOf(empty));
    assert.deepStrictEqual(tree(target), {});
    assert.strictEqual(modeOf(target), 0o750);
  });

  it("leaves alloco's files out of a backup, a hard link to one kept whole", async () => {
    const volume = serverVolume();
    put(volume, "config/motd.txt", "managed");
    put(volume, ".alloco/steamcmd.sh", "steam");
    put(volume, "world/.alloco/kept", "the server's");
    const exclude = ["config/motd.txt", "world.bak", "plugins"];
    const archive = await backupOf(volume, { exclude, leaveOut: [SCRATCH] });
    const target = sentinel();
    await restoreInto(target, archive);
    const kept = tree(target);
    for (const name of ["config/motd.txt", "world.bak", ".alloco"]) assert.notProperty(kept, name);
    assert.strictEqual(kept["world.dat"], "level");
    assert.strictEqual(kept["world/.alloco/kept"], "the server's");
    // An excluded name that is a folder is the server's.
    assert.strictEqual(kept["plugins/a.jar"], "jar");
  });

  it("does not restore alloco's files, nor what links to them", async () => {
    const volume = serverVolume();
    put(volume, "config/motd.txt", "old copy");
    const archive = await backupOf(volume);
    const target = sentinel();
    await restoreInto(target, archive, { exclude: ["config/motd.txt", "world.bak"] });
    const restored = tree(target);
    for (const name of ["config/motd.txt", "world.dat", "world.bak"]) {
      assert.notProperty(restored, name);
    }
    assert.strictEqual(restored["plugins/a.jar"], "jar");
  });

  it.each(["gz", "bz2", "xz", "zst", "zip"] as const)(
    "restores a %s someone uploaded, and takes it for no backup",
    async (format) => {
      const members = [{ name: "world/" }, { name: "world/level.dat", content: "level" }];
      const archive = fileOf(
        format === "zip" ? await zipOf(...members) : compressedAs(format, await tarOf(...members)),
      );
      const target = sentinel();
      if (format !== "zst") {
        const refused = await stoppedWith(() => restoreInto(target, archive), false, Refused);
        assert.include(refused, "a backup is a zstd-compressed or plain tar");
        assert.deepStrictEqual(tree(target), KEPT);
      }
      await restoreInto(target, archive, { sha256: digestOf(archive), source: "upload" });
      assert.deepStrictEqual(tree(target), { world: "/", "world/level.dat": "level" });
    },
  );

  it("lands an upload without special bits, every folder open to its owner", async () => {
    const archive = await archiveOf(
      { name: "./", mode: 0o1777 },
      { name: "./bin/", mode: 0o2755 },
      { name: "./locked/", mode: 0 },
      { name: "./locked/inner", content: "i", mode: 0o4600 },
    );
    const modes = async (source: RestoreJob["source"]) => {
      const target = sentinel();
      await restoreInto(target, archive, { source });
      const found = ["", "bin", "locked"].map((name) => modeOf(NodePath.join(target, name)));
      NodeFS.chmodSync(NodePath.join(target, "locked"), 0o700);
      return [...found, modeOf(NodePath.join(target, "locked/inner"))];
    };
    assert.deepStrictEqual(await modes("upload"), [0o777, 0o755, 0o700, 0o600]);
    assert.deepStrictEqual(await modes("backup"), [0o1777, 0o2755, 0, 0o600]);
  });

  it.each<readonly [string, ReadonlyArray<Member>, Partial<RestoreJob>, Reason]>([
    ["an absolute name", [{ name: "/etc/cron.d/x", content: "x" }], {}, Refused],
    [
      "a path through a symlink",
      [
        { name: "./d", type: "symlink", link: "." },
        { name: "./d/x", content: "x" },
      ],
      {},
      Refused,
    ],
    ["a device", [{ name: "./null", type: "character-device" }], {}, Refused],
    ["a file where alloco's go", [{ name: "conf" }], { exclude: ["conf/motd"] }, Refused],
    ["what is not the backup recorded", [{ name: "./a" }], { sha256: "0" }, Refused],
    ["nothing at all", [], {}, Refused],
    ["what cannot fit", [{ name: "a" }, { name: "b" }], { room: { ...ROOM, inodes: 1 } }, DiskFull],
  ])("refuses %s, as its check does, before deleting anything", async (_n, members, extra, why) => {
    const target = sentinel();
    const job = jobOf(target, await archiveOf(...members), extra);
    const { shared: _, ...checked } = job;
    const said = await stoppedWith(() => check(checked), false, why);
    assert.strictEqual(await stoppedWith(() => restore(job), false, why), said);
    assert.deepStrictEqual(tree(target), KEPT);
  });

  it("checks an archive without opening the volume", async () => {
    const volume = NodePath.join(scratch(), "nowhere");
    const { shared: _, ...job } = jobOf(volume, await backupOf(serverVolume()));
    await check(job);
    assert.isFalse(NodeFS.existsSync(volume));
    const missing = { ...job, archive: NodePath.join(scratch(), "absent") };
    await stoppedWith(() => check(missing), false, Error);
  });

  it("empties the volume whatever it holds, without following its symlinks", async () => {
    const target = sentinel();
    const outside = scratch();
    put(outside, "kept", "kept");
    put(target, "locked/old", "");
    NodeFS.chmodSync(NodePath.join(target, "locked"), 0o500);
    NodeFS.symlinkSync(outside, NodePath.join(target, "link"));
    NodeFS.writeFileSync(Buffer.from(`${target}/caf\xe9`, "latin1"), "not UTF-8");
    await restoreInto(target, await archiveOf({ name: "./a", content: "a" }));
    assert.deepStrictEqual(tree(target), { a: "a" });
    assert.deepStrictEqual(tree(outside), { kept: "kept" });
  });

  it(
    "restores over folders the server closed to its own user",
    { tags: ["unprivileged"] },
    async () => {
      const target = sentinel();
      put(target, "closed/inner/file", "x");
      NodeFS.chmodSync(NodePath.join(target, "closed/inner"), 0o400);
      NodeFS.chmodSync(NodePath.join(target, "closed"), 0);
      await restoreInto(target, await archiveOf({ name: "new", content: "new" }));
      assert.deepStrictEqual(tree(target), { new: "new" });
    },
  );

  it("says so when the archive it checked is another one by the time it lands", async () => {
    const archive = await archiveOf({ name: "a", content: "checked" });
    const other = await tarOf({ name: "a", content: "swapped" });
    const emptied = vi.spyOn(Root.prototype, "empty").mockImplementation(() => {
      NodeFS.writeFileSync(archive, other);
    });
    const said = stoppedWith(() => restoreInto(serverVolume(), archive), true, Refused);
    assert.include(
      await said.finally(() => emptied.mockRestore()),
      "changed while it was restored",
    );
  });

  it("says the volume was changed when it cannot be written to the disk", async () => {
    const archive = await backupOf(serverVolume());
    const job = jobOf(sentinel(), archive);
    const tools = { setfacl: "", sync: "false" };
    await stoppedWith(() => restore(job, tools), true, Error);
  });

  const MiB = 1024 * 1024;
  const random = NodeCrypto.randomBytes(2 * MiB);

  it.each<readonly [string, Uint8Array, (out: string) => Partial<BackupJob>, string]>([
    ["outgrows its room", random, () => ({ maxBytes: MiB }), "outgrew"],
    [
      "outgrows the room of its snapshot",
      new Uint8Array(2 * MiB),
      (out) => ({ maxBytes: MiB, snapshot: `${out}/snapshot` }),
      "outgrew",
    ],
    [
      "would keep a paused server waiting",
      new Uint8Array(2 * MiB),
      (out) => ({ maxReadBytes: 2 * MiB - 1, snapshot: `${out}/snapshot` }),
      "while its servers are paused",
    ],
  ])("stops a backup that %s, leaving nothing", async (_name, contents, extra, reason) => {
    const volume = sentinel();
    put(volume, "a.mca", contents);
    const out = scratch();
    const failed = await failureOf(() =>
      backupOf(volume, { archive: `${out}/archive.tar`, ...extra(out) }),
    );
    assert.instanceOf(failed, Refused);
    assert.include(String(failed), reason);
    assert.deepStrictEqual(NodeFS.readdirSync(out), []);
  });

  it("backs up a file its owner may not read, leaving its mode as it was", async () => {
    const volume = sentinel();
    const secret = NodePath.join(volume, "keep/file");
    NodeFS.chmodSync(secret, 0);
    const target = sentinel();
    await restoreInto(target, await backupOf(volume));
    const landed = NodePath.join(target, "keep/file");
    assert.deepStrictEqual([modeOf(secret), modeOf(landed)], [0, 0]);
    NodeFS.chmodSync(landed, 0o600);
    assert.strictEqual(NodeFS.readFileSync(landed, "utf8"), "kept");
  });

  it("refuses a backup of a name no archive carries, naming it", async () => {
    const volume = sentinel();
    NodeFS.writeFileSync(Buffer.from(`${volume}/keep/caf\xe9.dat`, "latin1"), "x");
    const failed = await failureOf(() => backupOf(volume));
    assert.instanceOf(failed, Refused);
    assert.include(String(failed), "keep/caf\uFFFD.dat: the name is not UTF-8");
    // One that spells the replacement character would be refused by its restore.
    const spelled = sentinel();
    put(spelled, "caf\uFFFD.dat", "x");
    assert.instanceOf(await failureOf(() => backupOf(spelled)), Refused);
  });
});
