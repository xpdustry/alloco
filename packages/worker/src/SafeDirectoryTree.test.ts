/**
 * The pinned-descriptor tree primitives: never through a symlink, at any component, the last one
 * included; each directory of a tree written in order opened once; nothing held past a rename.
 */
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";

import { assert, describe, it } from "@effect/vitest";

import { MAX_DEPTH } from "./ArchiveChecker.ts";
import { extract } from "./Extract.ts";
import { Root } from "./SafeDirectoryTree.ts";
import { put, scratch, tarOf, TEST_KEY, tree } from "./TestTrees.ts";

const codeOf = (run: () => unknown) => {
  try {
    run();
    return "ok";
  } catch (error) {
    return error instanceof Error && "code" in error ? String(error.code) : String(error);
  }
};

/** A volume with a symlink to a sibling directory holding a sentinel file. */
const besideSibling = () => {
  const root = NodePath.join(scratch(), "v");
  put(root, "keep/file", "kept");
  const sibling = scratch();
  put(sibling, "sentinel.txt", "fixture data");
  NodeFS.symlinkSync(sibling, NodePath.join(root, "linked"));
  return { root, sibling };
};

describe("Tree", () => {
  it("never pins a directory through a symlink, whichever component it is", () => {
    const { root, sibling } = besideSibling();
    const pinned = Root.open(root);
    try {
      assert.strictEqual(
        codeOf(() => pinned.lstat("linked/sentinel.txt")),
        "ENOTDIR",
      );
      assert.strictEqual(
        codeOf(() => pinned.withDir("linked", () => undefined)),
        "ENOTDIR",
      );
      assert.strictEqual(
        codeOf(() => pinned.mkdir("linked/made", 0o755)),
        "ENOTDIR",
      );
      // Through a symlink nothing is there to remove.
      pinned.removeAll("linked/sentinel.txt");
      // The symlink itself is an entry like any other: removing it leaves its target alone.
      pinned.removeAll("linked");
    } finally {
      pinned.close();
    }
    assert.deepStrictEqual(tree(sibling), { "sentinel.txt": "fixture data" });
    assert.deepStrictEqual(tree(root), { keep: "/", "keep/file": "kept" });
  });

  it("forgets what it pinned below a name once that name is renamed or removed", () => {
    const root = NodePath.join(scratch(), "v");
    put(root, "a/b/c/file", "one");
    put(root, "other/b/c/file", "two");
    const pinned = Root.open(root);
    try {
      assert.strictEqual(pinned.lstat("a/b/c/file").size, 3n);
      pinned.rename("a", "moved");
      pinned.rename("other", "a");
      // `a/b/c` was pinned while it was the first tree: it now names the second.
      pinned.withParent("a/b/c/file", (dir, base) =>
        assert.strictEqual(NodeFS.readFileSync(`/proc/self/fd/${dir}/${base}`, "utf8"), "two"),
      );
      pinned.removeAll("a");
      put(root, "a/b/c/file", "three");
      pinned.withParent("a/b/c/file", (dir, base) =>
        assert.strictEqual(NodeFS.readFileSync(`/proc/self/fd/${dir}/${base}`, "utf8"), "three"),
      );
    } finally {
      pinned.close();
    }
  });

  it(`lands a tree ${MAX_DEPTH} directories deep opening each directory a few times, not once per entry`, async () => {
    const root = NodePath.join(scratch(), "v");
    const chain = Array.from({ length: MAX_DEPTH - 1 }, () => "d").join("/");
    const files = Array.from({ length: 200 }, (_, i) => ({ name: `${chain}/f${i}`, content: "x" }));
    put(root, "a.tar", await tarOf(...files));
    const opened = { directories: 0 };
    const openSync = NodeFS.openSync;
    const counting = (...args: Parameters<typeof NodeFS.openSync>) => {
      const flags = args[1];
      if (typeof flags === "number" && (flags & NodeFS.constants.O_DIRECTORY) !== 0) {
        opened.directories += 1;
      }
      return openSync(...args);
    };
    // Node's own modules' named exports follow their CommonJS object once synced.
    const NodeFSDefault = NodeProcess.getBuiltinModule("node:fs");
    Object.assign(NodeFSDefault, { openSync: counting });
    NodeModule.syncBuiltinESMExports();
    try {
      await extract(
        {
          exclude: [],
          replace: true,
          volume: root,
          archive: "a.tar",
          into: "",
          staging: ".alloco-extract-op",
          room: null,
          shared: false,
        },
        TEST_KEY,
      );
    } finally {
      Object.assign(NodeFSDefault, { openSync });
      NodeModule.syncBuiltinESMExports();
    }
    assert.strictEqual(NodeFS.readFileSync(NodePath.join(root, chain, "f199"), "utf8"), "x");
    // Landing, finishing and merging each walk the chain once or twice; resolving every path
    // from the top took an open per directory per file: 200 × 127.
    assert.isBelow(opened.directories, 8 * MAX_DEPTH);
  });
});
