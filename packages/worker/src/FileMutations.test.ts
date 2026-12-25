import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";

import { compress } from "./Compress.ts";
import { extract } from "./Extract.ts";
import { remove, rename } from "./FileMutations.ts";
import { put, runJob, scratch, tarOf, TEST_KEY, tree } from "./TestTrees.ts";
import { Exists, Missing, Refused } from "./WorkerRefusals.ts";

/** Files' worker runs as the volume's owner with no capability: a mode refuses it, never root. */
const UNPRIVILEGED = { tags: ["unprivileged"] };

const volume = () => {
  const root = NodePath.join(scratch(), "v");
  put(root, "keep/file", "kept");
  return root;
};

const failureOf = (run: () => unknown) => {
  try {
    run();
    return undefined;
  } catch (error) {
    return error;
  }
};

describe("Changes", () => {
  it("renames onto a free name only, a dangling symlink and a directory included", () => {
    const root = volume();
    put(root, "a", "a");
    NodeFS.symlinkSync("nowhere", NodePath.join(root, "dangling"));
    for (const taken of ["keep", "dangling", "keep/file"]) {
      assert.instanceOf(
        failureOf(() => rename({ exclude: [], volume: root, from: "a", to: taken }, TEST_KEY)),
        Exists,
      );
    }
    assert.instanceOf(
      failureOf(() => rename({ exclude: [], volume: root, from: "gone", to: "b" }, TEST_KEY)),
      Missing,
    );
    assert.instanceOf(
      failureOf(() =>
        rename({ exclude: [], volume: root, from: "keep", to: "keep/inside" }, TEST_KEY),
      ),
      Refused,
    );
    rename({ exclude: [], volume: root, from: "a", to: "keep/a" }, TEST_KEY);
    assert.deepStrictEqual(tree(root), {
      dangling: "-> nowhere",
      keep: "/",
      "keep/a": "a",
      "keep/file": "kept",
    });
  });

  it("refuses the volume itself, paths that leave it, and alloco's own names", () => {
    const root = volume();
    for (const [from, to] of [
      ["", "x"],
      ["keep", ""],
      ["../x", "y"],
      ["keep", ".alloco-extract-x"],
      ["keep", ".alloco-1.tmp"],
    ] as const) {
      assert.instanceOf(
        failureOf(() => rename({ exclude: [], volume: root, from, to }, TEST_KEY)),
        Refused,
      );
    }
    assert.instanceOf(
      failureOf(() => remove({ exclude: [], volume: root, path: "" }, TEST_KEY)),
      Refused,
    );
    assert.deepStrictEqual(tree(root), { keep: "/", "keep/file": "kept" });
  });

  it(
    "removes what an archive locked its owner out of, and never follows a symlink (unprivileged)",
    UNPRIVILEGED,
    async () => {
      const root = volume();
      const outside = scratch();
      put(outside, "secret", "s");
      put(root, "srv/locked/inner/f", "x");
      NodeFS.symlinkSync(outside, NodePath.join(root, "srv/locked/out"));
      NodeFS.chmodSync(NodePath.join(root, "srv/locked/inner"), 0o000);
      NodeFS.chmodSync(NodePath.join(root, "srv/locked"), 0o100);
      // What Files used to run: it cannot.
      const shell = NodeChildProcess.spawnSync("rm", ["-rf", "--", NodePath.join(root, "srv")]);
      assert.notStrictEqual(shell.status, 0);
      remove({ exclude: [], volume: root, path: "srv" }, TEST_KEY);
      assert.deepStrictEqual(tree(root), { keep: "/", "keep/file": "kept" });
      assert.deepStrictEqual(tree(outside), { secret: "s" });
      remove({ exclude: [], volume: root, path: "nothing-there" }, TEST_KEY);
    },
  );

  it("says which refusal it was on its result line", async () => {
    const root = volume();
    const exists = await runJob("rename", {
      exclude: [],
      volume: root,
      from: "keep/file",
      to: "keep",
    });
    assert.deepInclude(exists, { code: 2 });
    assert.deepInclude(exists.result, { status: "refused", exists: true });
    const missing = await runJob("rename", { exclude: [], volume: root, from: "nope", to: "x" });
    assert.deepInclude(missing.result, { status: "refused", missing: true });
    const removed = await runJob("remove", { exclude: [], volume: root, path: "keep" });
    assert.deepInclude(removed, { code: 0, result: { status: "ok" } });
  });
});

describe("Leftovers", () => {
  /** A volume a killed extraction and a killed compression left their scratch in. */
  const littered = () => {
    const root = volume();
    put(root, ".alloco-extract-killed/deep/locked/f", "half an archive");
    NodeFS.chmodSync(NodePath.join(root, ".alloco-extract-killed/deep/locked"), 0o000);
    put(root, ".alloco-pack-0123456789abcdef.tmp", "half an archive");
    put(root, ".alloco-00000a.tmp", "half a save");
    put(root, ".alloco-notes", "a server's own");
    put(root, "keep/.alloco-extract-x/f", "not at the root: the user's own");
    return root;
  };

  it.each([
    [
      "rename",
      async (root: string) =>
        rename({ exclude: [], volume: root, from: "keep/file", to: "file" }, TEST_KEY),
    ],
    [
      "remove",
      async (root: string) => remove({ exclude: [], volume: root, path: "file" }, TEST_KEY),
    ],
    [
      "compress",
      async (root: string) =>
        compress(
          {
            exclude: [],
            replace: true,
            volume: root,
            sources: ["keep"],
            archive: "k.tar",
            format: "tar",
            maxBytes: null,
          },
          TEST_KEY,
        ),
    ],
    [
      "extract",
      async (root: string) => {
        put(root, "a.tar", await tarOf({ name: "x", content: "x" }));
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
      },
    ],
  ] as const)("are swept by the next %s on the volume", async (_job, job) => {
    const root = littered();
    await job(root);
    const left = tree(root);
    assert.deepStrictEqual(
      Object.keys(left).filter((name) => name.startsWith(".alloco-")),
      [".alloco-notes"],
    );
    assert.deepInclude(left, {
      ".alloco-notes": "a server's own",
      "keep/.alloco-extract-x/f": "not at the root: the user's own",
    });
  });
});
