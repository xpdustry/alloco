/** What the tree primitives promise when the tree moves under them. */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";

import type { Entry } from "./ArchiveChecker.ts";
import { contentsOf, Root, walk, Writer } from "./SafeDirectoryTree.ts";
import { failureOf, put, scratch, tarOf, tree } from "./TestTrees.ts";
import { restore } from "./VolumeArchiveJobs.ts";
import { Stopped } from "./WorkerRefusals.ts";

const file = (name: string, size: number): Entry => ({
  name,
  kind: "regular file",
  mode: 0o644,
  uid: 0,
  gid: 0,
  size,
  link: "",
  mtime: undefined,
});

const withRoot = async (
  files: Readonly<Record<string, string>>,
  use: (root: Root, path: string) => unknown,
) => {
  const path = NodePath.join(scratch(), "v");
  NodeFS.mkdirSync(path);
  for (const [name, contents] of Object.entries(files)) put(path, name, contents);
  const root = new Root(path);
  try {
    await use(root, path);
  } finally {
    root.close();
  }
};

describe("Tree rules", () => {
  it("never opens a folder through a symlink, whichever part of the path it is", () =>
    withRoot({ "a/b/c": "c" }, (root, path) => {
      NodeFS.symlinkSync("a", NodePath.join(path, "to-a"));
      NodeFS.symlinkSync("b", NodePath.join(path, "a/to-b"));
      assert.isDefined(root.lstat("a/b/c"));
      for (const through of ["to-a/b/c", "a/to-b/c"]) {
        assert.isUndefined(root.lstat(through));
        assert.throws(() => root.at(through));
      }
    }));

  it("follows a folder's name, not the folder, once it is renamed", () =>
    withRoot({ "a/f": "a", "b/f": "b" }, (root) => {
      assert.strictEqual(NodeFS.readFileSync(root.at("a/f"), "utf8"), "a");
      root.rename("a", "c", "keep");
      root.rename("b", "a", "keep");
      assert.strictEqual(NodeFS.readFileSync(root.at("a/f"), "utf8"), "b");
    }));

  it("never lands an entry over one already there, nor one of another length", () =>
    withRoot({ kept: "kept" }, async (root, path) => {
      const writer = new Writer(root, { mode: () => 0o644 });
      for (const [name, bytes] of [
        ["kept", "new"],
        ["short", "ab"],
        ["long", "abcd"],
      ] as const) {
        assert.instanceOf(
          await failureOf(() => writer.write(file(name, 3), [Buffer.from(bytes)])),
          Error,
        );
      }
      assert.strictEqual(tree(path)["kept"], "kept");
    }));

  it("refuses to read a file or enter a folder swapped after it was seen", () =>
    withRoot({ "d/seen": "", "e/new": "", f: "seen", g: "swapped" }, async (root, path) => {
      const swap = (seen: string, other: string) => () => {
        for (const item of walk(root, { dir: "" })) {
          if (item.entry.name !== seen) continue;
          NodeFS.renameSync(NodePath.join(path, seen), NodePath.join(path, `${seen}-old`));
          NodeFS.renameSync(NodePath.join(path, other), NodePath.join(path, seen));
          for (const _ of contentsOf(item));
        }
      };
      for (const run of [swap("d", "e"), swap("f", "g")]) {
        assert.include(String(await failureOf(run)), "changed while it was read");
      }
    }));

  it("never packs a file that shrinks while it is read as if it were whole", () =>
    withRoot({ f: "seen" }, async (root, path) => {
      const reading = () => {
        for (const item of walk(root, { dir: "" })) {
          if (item.entry.name === "f") NodeFS.truncateSync(NodePath.join(path, "f"), 1);
          for (const _ of contentsOf(item));
        }
      };
      assert.include(String(await failureOf(reading)), "f shrank while it was read");
    }));

  it(
    "refuses a restore over a volume holding another user's entry, deleting nothing",
    { tags: ["root"] },
    async () => {
      const volume = NodePath.join(scratch(), "v");
      put(volume, "mine/theirs.txt", "theirs");
      NodeFS.chownSync(NodePath.join(volume, "mine/theirs.txt"), 1003, 1003);
      const archive = NodePath.join(scratch(), "in.tar");
      NodeFS.writeFileSync(archive, await tarOf({ name: "./" }, { name: "new", content: "n" }));
      const before = tree(volume);
      const room = { bytes: 1 << 30, inodes: null, blockBytes: 4096 };
      const job = { volume, archive, source: "backup", sha256: "", room, exclude: [] } as const;
      const failed = await failureOf(() => restore({ ...job, shared: null }));
      assert.isTrue(failed instanceof Stopped && !failed.mutated);
      assert.deepStrictEqual(tree(volume), before);
      NodeFS.chmodSync(NodePath.join(volume, "mine"), 0o500);
      const opened = await failureOf(() => restore({ ...job, shared: null }));
      assert.isTrue(opened instanceof Stopped && opened.mutated, "it opened a folder first");
    },
  );
});
