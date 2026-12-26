import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";

import { assert, describe, it, vi } from "@effect/vitest";

import { extract } from "./Extract.ts";
import { Root, Writer } from "./SafeDirectoryTree.ts";
import { put, scratch, tarOf, TEST_KEY, tree } from "./TestTrees.ts";
import type { ExtractJob } from "./WorkerJobs.ts";
import { JOURNAL_KEY_ENV } from "./WorkerProtocol.ts";
import { DiskFull, isNoSpace } from "./WorkerRefusals.ts";

const has = (tool: string) =>
  NodeChildProcess.spawnSync("sh", ["-c", `command -v ${tool}`]).status === 0;
const STAGING = ".alloco-extract-op";

const sh = (command: string, ...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync(command, args, { encoding: "utf8" });

/** A fresh XFS with project quotas, mounted for the test's length. */
const xfs = () => {
  const dir = scratch();
  const image = NodePath.join(dir, "xfs.img");
  const mount = NodePath.join(dir, "mnt");
  NodeFS.mkdirSync(mount);
  sh("truncate", "-s", "320M", image);
  sh("mkfs.xfs", "-q", image);
  sh("mount", "-o", "loop,prjquota", image, mount);
  return {
    mount,
    unmount: () => sh("umount", mount),
    /** Makes `dir` project `id`'s, everything below it charged to it. */
    project: (path: string, id: number) =>
      sh("xfs_quota", "-x", "-c", `project -s -p ${path} ${id}`, mount),
    limit: (id: number, kib: number) =>
      sh("xfs_quota", "-x", "-c", `limit -p bhard=${kib}k ${id}`, mount),
    /** Project `id`'s usage, in KiB, everything written so far allocated. */
    used: (id: number) => {
      sh("sync", "-f", mount);
      const report = sh("xfs_quota", "-x", "-c", "report -p -N -b", mount);
      const line = report.split("\n").find((row) => row.trim().startsWith(`#${id} `));
      return Number(line?.trim().split(/\s+/u)[1] ?? "0");
    },
  };
};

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

describe.skipIf(!has("mkfs.xfs") || !has("xfs_quota"))(
  "Extract under a real quota",
  { tags: ["root"] },
  () => {
    /**
     * Extracts into a volume whose writers take what room is left (as a server writing while
     * the extraction runs would) at `when`: what the renames did, and how the job ended.
     */
    const filledAt = async (volume: string, when: "landed" | "merging") => {
      // oxlint-disable-next-line typescript/unbound-method -- called back with its own receiver
      const finish = Writer.prototype.finish;
      // oxlint-disable-next-line typescript/unbound-method -- called back with its own receiver
      const rename = Root.prototype.rename;
      if (when === "landed") {
        Writer.prototype.finish = function (this: Writer) {
          finish.call(this);
          fillUp(NodePath.join(volume, "filler"));
        };
      }
      let filled = when === "landed";
      const renames = vi.spyOn(Root.prototype, "rename").mockImplementation(function (
        this: Root,
        from: string,
        to: string,
        flags?: number,
      ) {
        if (!filled && from.startsWith(".alloco-extract-op/")) {
          filled = true;
          fillUp(NodePath.join(volume, "filler"));
        }
        rename.call(this, from, to, flags);
      });
      try {
        const error = await extract(jobIn(volume), TEST_KEY).then(
          () => undefined,
          (thrown: unknown) => thrown,
        );
        const moves = renames.mock.results.map((result, index) =>
          String(renames.mock.calls[index]?.[0]).startsWith(".alloco-extract-op/")
            ? result.type === "throw" && result.value instanceof Error && "code" in result.value
              ? String(result.value.code)
              : result.type
            : "journal",
        );
        return { error, moves: moves.filter((move) => move !== "journal") };
      } finally {
        renames.mockRestore();
        Writer.prototype.finish = finish;
      }
    };

    it("moves everything back when the project quota runs out half-way through the merge", async () => {
      const fs = xfs();
      try {
        const volume = NodePath.join(fs.mount, "v");
        NodeFS.mkdirSync(volume);
        fs.project(volume, 42);
        await fill(volume, true);
        const out = tree(NodePath.join(volume, "out"));
        fs.limit(42, fs.used(42) + 4096);
        const { error, moves } = await filledAt(volume, "merging");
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
      } finally {
        fs.unmount();
      }
    });

    it("refuses as a full disk, before anything moves, when not even the merge's journal fits", async () => {
      const fs = xfs();
      try {
        const volume = NodePath.join(fs.mount, "v");
        NodeFS.mkdirSync(volume);
        fs.project(volume, 42);
        await fill(volume, true);
        const out = tree(NodePath.join(volume, "out"));
        fs.limit(42, fs.used(42) + 4096);
        const { error, moves } = await filledAt(volume, "landed");
        assert.deepStrictEqual(moves, []);
        assert.instanceOf(error, DiskFull);
        assert.deepStrictEqual(tree(NodePath.join(volume, "out")), out);
        assert.deepStrictEqual(NodeFS.readdirSync(volume).toSorted(), ["a.tar", "filler", "out"]);
      } finally {
        fs.unmount();
      }
    });
  },
);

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
      env: { ...NodeProcess.env, [JOURNAL_KEY_ENV]: TEST_KEY.toString("hex") },
    },
  );

describe("A shared volume another server writes to", { tags: ["root"] }, () => {
  it("sweeps a journal only that server can read, and does the job", () => {
    const volume = NodePath.join(scratch(), "v");
    put(volume, "gone", "gone");
    put(volume, `${STAGING}.journal`, "forged");
    NodeFS.mkdirSync(NodePath.join(volume, STAGING));
    const { workerUid, workerGid } = workerIds();
    NodeFS.chmodSync(NodePath.dirname(volume), 0o755);
    for (const path of ["", "gone", STAGING]) {
      NodeFS.chownSync(NodePath.join(volume, path), workerUid, workerGid);
    }
    const journal = NodePath.join(volume, `${STAGING}.journal`);
    NodeFS.chownSync(journal, workerUid + 1, workerGid);
    NodeFS.chmodSync(journal, 0o600);
    const ran = runAs(workerUid, workerGid, "remove", { volume, path: "gone", exclude: [] });
    assert.strictEqual(ran.status, 0, ran.stderr);
    assert.deepStrictEqual(tree(volume), {});
  });
});

describe("Extract into a shared volume", { tags: ["root"] }, () => {
  it("refuses, before anything moves, to replace another user's file in a sticky directory", async () => {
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
    assert.include(
      ran.stderr,
      "shared/theirs.txt: another user's entry is there, in a sticky directory",
    );
    assert.deepStrictEqual(tree(volume), before);
  });
});
