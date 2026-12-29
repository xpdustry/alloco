import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";

import { assert, describe, it, vi } from "@effect/vitest";

import { extract } from "./Extract.ts";
import { Root } from "./SafeDirectoryTree.ts";
import { failureOf, HAS_XFS, put, scratch, tarOf, tree, xfs } from "./TestTrees.ts";
import type { ExtractJob } from "./WorkerJobs.ts";
import { DiskFull, errnoCode, isNoSpace } from "./WorkerRefusals.ts";

const STAGING = ".alloco-extract-op";

/** Writes zeros to `path` until the filesystem or a quota says there is no more room. */
const fillUp = (path: string) => {
  const fd = NodeFS.openSync(path, "w");
  const block = Buffer.alloc(64 * 1024);
  try {
    for (;;) {
      NodeFS.writeSync(fd, block);
      NodeFS.fsyncSync(fd);
    }
  } catch (error) {
    if (!isNoSpace(error)) throw error;
  } finally {
    NodeFS.closeSync(fd);
  }
};

/** The same volume each time: an archive of long names that grow a directory by many blocks. */
const fill = async (volume: string, existing: boolean) => {
  NodeFS.mkdirSync(NodePath.join(volume, "out"), { recursive: true });
  if (existing) {
    put(volume, "out/keep", "kept");
    put(volume, "out/f0000", "replaced, then put back");
  }
  const names = Array.from(
    { length: 1500 },
    (_, i) => `f${String(i).padStart(4, "0")}${"x".repeat(200)}`,
  );
  put(
    volume,
    "a.tar",
    await tarOf({ name: "f0000", content: "new" }, ...names.map((name) => ({ name, content: "" }))),
  );
};

const jobIn = (volume: string): ExtractJob => ({
  exclude: [],
  replace: true,
  volume,
  archive: "a.tar",
  into: "out",
  staging: STAGING,
  room: null,
  shared: false,
});

describe.skipIf(!HAS_XFS)("Extract under a real quota", { tags: ["root"] }, () => {
  /**
   * Extracts into a volume whose writers take what room is left as the merge begins, as a server
   * writing meanwhile would: what the renames did, and how the job ended.
   */
  const filledMeanwhile = async (volume: string) => {
    // oxlint-disable-next-line typescript/unbound-method -- called back with its own receiver
    const rename = Root.prototype.rename;
    const moves: Array<string> = [];
    const renames = vi.spyOn(Root.prototype, "rename").mockImplementation(function (
      this: Root,
      from: string,
      to: string,
      taken: Parameters<typeof rename>[2],
    ) {
      if (moves.length === 0) fillUp(NodePath.join(volume, "filler"));
      try {
        rename.call(this, from, to, taken);
        moves.push("moved");
      } catch (error) {
        moves.push(errnoCode(error) ?? String(error));
        throw error;
      }
    });
    try {
      return { error: await failureOf(() => extract(jobIn(volume))), moves };
    } finally {
      renames.mockRestore();
    }
  };

  it("moves everything back when the project quota runs out half-way through the merge", async () => {
    const fs = xfs();
    const volume = NodePath.join(fs.mount, "v");
    NodeFS.mkdirSync(volume);
    fs.project(volume, 42);
    await fill(volume, true);
    const out = tree(NodePath.join(volume, "out"));
    fs.limit(42, fs.used(42) + 4096);
    const { error, moves } = await filledMeanwhile(volume);
    // XFS says a project quota ran out as ENOSPC, the other filesystems EDQUOT.
    const stopped = moves.findIndex((move) => move === "ENOSPC" || move === "EDQUOT");
    assert.isAbove(stopped, 0, `${String(error)}; ${moves.join(", ")}`);
    assert.instanceOf(error, DiskFull);
    assert.deepStrictEqual(tree(NodePath.join(volume, "out")), out);
    assert.deepStrictEqual(
      NodeFS.readdirSync(volume).toSorted(),
      ["a.tar", "filler", "out"],
      "nothing of the staging is left",
    );
  });
});

/** A CI checkout may sit inside a 0750 home directory that only its owner can traverse. */
const workerIds = () => {
  const owner = NodeFS.statSync(import.meta.dirname);
  return owner.uid > 0
    ? { workerUid: owner.uid, workerGid: owner.gid }
    : { workerUid: 1000, workerGid: 1000 };
};

const runAs = (uid: number, gid: number, job: string, input: unknown) =>
  NodeChildProcess.spawnSync(
    NodeProcess.execPath,
    [NodePath.join(import.meta.dirname, "Main.ts"), job, JSON.stringify(input)],
    {
      uid,
      gid,
      encoding: "utf8",
    },
  );

describe("A shared volume another server writes to", { tags: ["root"] }, () => {
  it("does the job beside that server's private folders under alloco's names", () => {
    const volume = NodePath.join(scratch(), "v");
    put(volume, "gone", "gone");
    put(volume, `${STAGING}/f`, "theirs");
    const { workerUid, workerGid } = workerIds();
    NodeFS.chmodSync(NodePath.dirname(volume), 0o755);
    for (const path of ["", "gone"]) {
      NodeFS.chownSync(NodePath.join(volume, path), workerUid, workerGid);
    }
    NodeFS.chownSync(NodePath.join(volume, STAGING), workerUid + 1, workerGid);
    NodeFS.chmodSync(NodePath.join(volume, STAGING), 0o700);
    const ran = runAs(workerUid, workerGid, "remove", { volume, path: "gone", exclude: [] });
    assert.strictEqual(ran.status, 0, ran.stderr);
    assert.include(ran.stderr, `${STAGING} was left in place: permission denied`);
    assert.deepStrictEqual(NodeFS.readdirSync(volume), [STAGING]);
  });
});

describe("Extract into a shared volume", { tags: ["root"] }, () => {
  it("puts everything back when another user's file in a sticky folder cannot be replaced", async () => {
    const volume = NodePath.join(scratch(), "v");
    NodeFS.mkdirSync(volume);
    NodeFS.chmodSync(NodePath.dirname(volume), 0o755);
    put(volume, "shared/theirs.txt", "theirs");
    put(
      volume,
      "a.tar",
      await tarOf(
        { name: "shared/mine.txt", content: "mine" },
        { name: "shared/theirs.txt", content: "mine" },
      ),
    );
    const { workerUid, workerGid } = workerIds();
    const stickyOwner = workerUid + 1;
    const otherUid = workerUid + 2;
    NodeFS.chownSync(volume, workerUid, workerGid);
    NodeFS.chownSync(NodePath.join(volume, "a.tar"), workerUid, workerGid);
    NodeFS.chownSync(NodePath.join(volume, "shared"), stickyOwner, workerGid);
    NodeFS.chmodSync(NodePath.join(volume, "shared"), 0o1777);
    NodeFS.chownSync(NodePath.join(volume, "shared/theirs.txt"), otherUid, otherUid);
    const before = tree(volume);
    const ran = runAs(workerUid, workerGid, "extract", { ...jobIn(volume), into: "" });
    assert.strictEqual(ran.status, 2, ran.stderr);
    assert.include(ran.stderr, "shared/theirs.txt: operation not permitted");
    assert.deepStrictEqual(tree(volume), before);
  });
});
