import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";

import { assert, describe, it } from "@effect/vitest";

import { failureOf, type Member, modeOf, put, scratch, tarOf } from "./TestTrees.ts";
import { RESTORE_TOOLS, restore } from "./VolumeArchiveJobs.ts";
import type { RestoreJob } from "./WorkerJobs.ts";
import { DiskFull, Stopped } from "./WorkerRefusals.ts";

const uid = NodeProcess.getuid?.() ?? 0;
const gid = NodeProcess.getgid?.() ?? 0;
const ROOT = { tags: ["root"] };
const ROOM = { bytes: 1 << 30, inodes: null, blockBytes: 4096 };

/** A `setfacl` that records each call's arguments, one per line, and fails if told to. */
const fakeSetfacl = (fails: boolean) => {
  const dir = scratch();
  const log = NodePath.join(dir, "calls");
  const script = NodePath.join(dir, "setfacl");
  NodeFS.writeFileSync(
    script,
    `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\n${fails ? "echo 'setfacl: /v/x: Operation not supported' >&2\nexit 1\n" : ""}`,
  );
  NodeFS.chmodSync(script, 0o755);
  const calls = () =>
    NodeFS.existsSync(log) ? NodeFS.readFileSync(log, "utf8").trim().split("\n") : [];
  return { script, calls };
};

const archiveOf = async (...members: ReadonlyArray<Member>) => {
  const path = NodePath.join(scratch(), "in.tar");
  NodeFS.writeFileSync(path, await tarOf(...members));
  return path;
};

const sharedJob = (volume: string, archive: string, owner: number, group: number): RestoreJob => ({
  volume,
  archive,
  source: "backup",
  sha256: "",
  room: ROOM,
  shared: { ownerUid: owner, shareGid: group },
  exclude: [],
});

/** Every entry below `root` (and `root`) that `owner` owns. */
const ownedBy = (root: string, owner: number) => {
  const found: Array<string> = [];
  const walk = (dir: string, rel: string) => {
    if (NodeFS.lstatSync(dir).uid === owner) found.push(rel === "" ? "." : rel);
    if (!NodeFS.lstatSync(dir).isDirectory()) return;
    for (const name of NodeFS.readdirSync(dir)) {
      walk(NodePath.join(dir, name), rel === "" ? name : `${rel}/${name}`);
    }
  };
  walk(root, "");
  return found.toSorted();
};

describe("Volume's shared restore", () => {
  it("gives the share group access with setfacl, directories' default mask rwx included", async () => {
    const volume = NodePath.join(scratch(), "v");
    NodeFS.mkdirSync(volume);
    const files = Array.from({ length: 300 }, (_, i) => ({ name: `d/f${i}`, content: "x", uid }));
    const archive = await archiveOf(
      { name: "./", uid },
      { name: "d/", uid },
      { name: "run.sh", content: "#!/bin/sh", mode: 0o755, uid },
      { name: "link", type: "symlink", link: "run.sh", uid },
      ...files,
    );
    const setfacl = fakeSetfacl(false);
    await restore(sharedJob(volume, archive, uid, gid), {
      ...RESTORE_TOOLS,
      setfacl: setfacl.script,
    });
    const modes = ["d", "d/f0", "run.sh"].map((name) => modeOf(NodePath.join(volume, name)));
    assert.deepStrictEqual(modes, [0o2775, 0o664, 0o775]);
    const calls = setfacl.calls();
    const dirs = `-m g:${gid}:rwx,m::rwx,d:g:${gid}:rwx,d:m::rwx -- ${volume} ${volume}/d`;
    assert.include(calls, dirs);
    assert.include(calls, `-m g:${gid}:rwx,m::rwx -- ${volume}/run.sh`);
    // A plain file's mask has no `x`. The symlink is never handed over.
    const plain = calls.filter((call) => call.startsWith(`-m g:${gid}:rwx,m::rw- -- `));
    assert.lengthOf(
      plain.flatMap((call) => call.split(" -- ")[1]?.split(" ") ?? []),
      300,
    );
    assert.notInclude(calls.join("\n"), `${volume}/link`);
  });

  it("stops on a setfacl failure, saying what setfacl said", async () => {
    const volume = NodePath.join(scratch(), "v");
    put(volume, "old", "old");
    const archive = await archiveOf({ name: "./", uid }, { name: "new", content: "n", uid });
    const error = await failureOf(() =>
      restore(sharedJob(volume, archive, uid, gid), {
        ...RESTORE_TOOLS,
        setfacl: fakeSetfacl(true).script,
      }),
    );
    assert.instanceOf(error, Stopped);
    assert.isTrue(error instanceof Stopped && error.mutated === true);
    assert.include(String(error instanceof Stopped ? error.reason : ""), "Operation not supported");
  });

  it("hands everything back to the owner when the disk fills half-way", ROOT, async () => {
    const owner = 1000;
    const group = 1001;
    const volume = NodePath.join(scratch(), "v");
    NodeFS.mkdirSync(volume);
    // A filesystem far smaller than the room the restore is told it has: it fills while landing.
    NodeChildProcess.execFileSync("mount", ["-t", "tmpfs", "-o", "size=256k", "tmpfs", volume]);
    try {
      put(volume, "old/file", "old");
      NodeFS.chmodSync(NodePath.join(volume, "old"), 0o1777);
      NodeFS.chownSync(NodePath.join(volume, "old"), 1002, group);
      NodeFS.chownSync(volume, owner, group);
      const big = "x".repeat(200 * 1024);
      const archive = await archiveOf(
        { name: "./", uid: owner },
        { name: "a", content: big, uid: owner },
        { name: "b", content: big, uid: 1002 },
      );
      const error = await failureOf(() =>
        restore(sharedJob(volume, archive, owner, group), {
          ...RESTORE_TOOLS,
          setfacl: fakeSetfacl(false).script,
        }),
      );
      assert.instanceOf(error, Stopped);
      assert.isTrue(error instanceof Stopped && error.mutated === true);
      assert.instanceOf(error instanceof Stopped ? error.reason : undefined, DiskFull);
      assert.deepStrictEqual(ownedBy(volume, 0), []);
    } finally {
      NodeChildProcess.execFileSync("umount", [volume]);
    }
  });

  it("gives each entry to its owner, another server's kept its own", ROOT, async () => {
    const [owner, other, group] = [1000, 1002, 1001];
    const volume = NodePath.join(scratch(), "v");
    put(volume, "theirs/sticky/f", "f");
    NodeChildProcess.execFileSync("chown", ["-R", `${other}:${group}`, volume]);
    NodeFS.chmodSync(NodePath.join(volume, "theirs/sticky"), 0o1777);
    NodeFS.chownSync(volume, owner, group);
    const archive = await archiveOf(
      { name: "./", uid: owner },
      { name: "mine", content: "m", uid: owner },
      { name: "root", content: "r", uid: 0 },
      { name: "d/", uid: other },
      { name: "d/theirs", content: "t", uid: other },
      { name: "java", type: "symlink", link: "/usr/bin/java", uid: other },
    );
    await restore(sharedJob(volume, archive, owner, group), { ...RESTORE_TOOLS, setfacl: "" });
    assert.deepStrictEqual(ownedBy(volume, other), ["d", "d/theirs", "java"]);
    assert.deepStrictEqual(ownedBy(volume, owner), [".", "mine", "root"]);
    for (const name of ["d/theirs", "java"])
      assert.strictEqual(NodeFS.lstatSync(NodePath.join(volume, name)).gid, group, name);
  });
});
