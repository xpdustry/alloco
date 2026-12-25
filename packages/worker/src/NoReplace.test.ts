/**
 * An archive job not asked to replace never replaces: what is already there when it plans is
 * counted and refused before anything moves, and what appears after is refused by the kernel
 * (a no-replace rename), the job undone, whatever appeared kept.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";

import { compress } from "./Compress.ts";
import { extract, mergeInto } from "./Extract.ts";
import { Root } from "./SafeDirectoryTree.ts";
import { put, scratch, tarOf, TEST_KEY, tree } from "./TestTrees.ts";
import { Exists } from "./WorkerRefusals.ts";

const STAGING = ".alloco-extract-op";

const extractJob = (root: string, replace: boolean) => ({
  volume: root,
  archive: "a.tar",
  into: "out",
  staging: STAGING,
  room: null,
  shared: false,
  exclude: [],
  replace,
});

const failureOf = (running: Promise<unknown>) =>
  running.then(
    () => undefined,
    (error: unknown) => error,
  );

describe("an archive job not asked to replace", () => {
  it("refuses an extraction naming anything already there, counted, before anything moves", async () => {
    const root = NodePath.join(scratch(), "v");
    put(root, "out/f", "theirs");
    put(root, "out/pre/x", "theirs");
    put(
      root,
      "a.tar",
      await tarOf(
        { name: "f", content: "mine" },
        { name: "pre/x", content: "mine" },
        { name: "pre/new", content: "mine" },
        { name: "new", content: "mine" },
      ),
    );
    const before = tree(root);
    const error = await failureOf(extract(extractJob(root, false), TEST_KEY));
    assert.instanceOf(error, Exists);
    assert.strictEqual(error instanceof Exists ? error.entries : undefined, 2);
    assert.include(String(error), "2 entries of the archive already exist in out");
    assert.deepStrictEqual(tree(root), before);

    await extract(extractJob(root, true), TEST_KEY);
    assert.strictEqual(tree(root)["out/f"], "mine");
  });

  it("merges into a directory already there, replacing nothing", async () => {
    const root = NodePath.join(scratch(), "v");
    put(root, "out/pre/x", "theirs");
    put(root, "a.tar", await tarOf({ name: "pre/new", content: "mine" }));
    await extract(extractJob(root, false), TEST_KEY);
    const out = tree(NodePath.join(root, "out"));
    assert.deepStrictEqual([out["pre/x"], out["pre/new"]], ["theirs", "mine"]);
  });

  it("is refused by the kernel for a name taken while the archive moves in, and undone", () => {
    const root = NodePath.join(scratch(), "v");
    put(root, "out/kept", "theirs");
    for (let i = 0; i < 20; i += 1) put(root, `${STAGING}/a-dir/f${i}`, "mine");
    put(root, `${STAGING}/zz-late`, "mine");
    const before = tree(NodePath.join(root, "out"));
    const pinned = Root.open(root);
    let call = 0;
    try {
      const stopped = mergeInto(pinned, STAGING, "out", {
        replace: false,
        key: TEST_KEY,
        rename: (from, to, flags) => {
          call += 1;
          // Another process writes `zz-late` once the first entry moved in.
          if (call === 2) put(root, "out/zz-late", "theirs");
          pinned.rename(from, to, flags);
        },
      });
      assert.instanceOf(stopped?.error, Exists);
      assert.isFalse(stopped?.kept);
    } finally {
      pinned.close();
    }
    assert.deepStrictEqual(tree(NodePath.join(root, "out")), { ...before, "zz-late": "theirs" });
  });

  it("is refused by the kernel for an archive that appears while it packs", async () => {
    const root = NodePath.join(scratch(), "v");
    put(root, "src/a", "data");
    const packing = failureOf(
      compress(
        {
          volume: root,
          sources: ["src"],
          archive: "src.tar",
          format: "tar",
          maxBytes: null,
          exclude: [],
          replace: false,
        },
        TEST_KEY,
      ),
    );
    // The job checked the name and started packing; someone writes it meanwhile.
    put(root, "src.tar", "theirs");
    const error = await packing;
    assert.instanceOf(error, Exists);
    assert.strictEqual(NodeFS.readFileSync(NodePath.join(root, "src.tar"), "utf8"), "theirs");
    assert.deepStrictEqual(
      NodeFS.readdirSync(root).filter((name) => name.startsWith(".alloco-")),
      [],
    );
  });
});
