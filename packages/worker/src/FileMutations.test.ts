import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";

import { remove, rename } from "./FileMutations.ts";
import { failureOf, put, runJob, scratch, tree } from "./TestTrees.ts";
import { Refused } from "./WorkerRefusals.ts";

const volumeWith = (...files: ReadonlyArray<string>) => {
  const root = NodePath.join(scratch(), "v");
  put(root, "keep/file", "kept");
  for (const name of files) put(root, name, name);
  return root;
};
const KEPT = { keep: "/", "keep/file": "kept" };

describe("Changes", () => {
  it.each([
    ["onto a folder", "a", "keep", { exists: true, entries: 1 }],
    ["onto a dangling symlink", "a", "dangling", { exists: true, entries: 1 }],
    ["what is not there", "gone", "b", { missing: true }],
    ["a folder into itself", "keep", "keep/inside", {}],
    ["the volume itself", "", "x", {}],
    ["to the volume itself", "keep", "", {}],
    ["a path that leaves the volume", "../x", "y", {}],
    ["to one of alloco's names", "keep", ".alloco-1.tmp", {}],
  ])("refuses to rename %s", async (_name, from, to, kind) => {
    const volume = volumeWith("a");
    NodeFS.symlinkSync("nowhere", NodePath.join(volume, "dangling"));
    const before = tree(volume);
    const failed = await failureOf(() => rename({ volume, from, to, exclude: [] }));
    assert.instanceOf(failed, Refused);
    assert.deepStrictEqual(failed instanceof Refused ? failed.kind : undefined, kind);
    assert.deepStrictEqual(tree(volume), before);
  });

  it("renames onto a free name", () => {
    const volume = volumeWith("a");
    rename({ volume, from: "a", to: "keep/a", exclude: [] });
    assert.deepStrictEqual(tree(volume), { ...KEPT, "keep/a": "a" });
  });

  it("removes what its owner is locked out of, and never follows a symlink", () => {
    const volume = volumeWith("srv/locked/inner/f");
    const outside = scratch();
    put(outside, "secret", "s");
    NodeFS.symlinkSync(outside, NodePath.join(volume, "srv/locked/out"));
    NodeFS.chmodSync(NodePath.join(volume, "srv/locked/inner"), 0);
    NodeFS.chmodSync(NodePath.join(volume, "srv/locked"), 0o100);
    remove({ volume, path: "srv", exclude: [] });
    remove({ volume, path: "nothing-there", exclude: [] });
    assert.deepStrictEqual(tree(volume), KEPT);
    assert.deepStrictEqual(tree(outside), { secret: "s" });
  });

  it("sweeps what interrupted jobs left, but not above a managed file", () => {
    const volume = volumeWith(
      ".alloco-extract-old/f",
      ".alloco-pack-1.tmp",
      ".alloco-extract-kept/motd",
      ".alloco-notes",
    );
    remove({ volume, path: "nothing-there", exclude: [".alloco-extract-kept/motd"] });
    assert.deepStrictEqual(NodeFS.readdirSync(volume).toSorted(), [
      ".alloco-extract-kept",
      ".alloco-notes",
      "keep",
    ]);
  });

  it("says which refusal it was on its result line", async () => {
    const volume = volumeWith();
    const ran = await runJob("rename", { volume, from: "nope", to: "x", exclude: [] });
    assert.strictEqual(ran.code, 2);
    assert.deepInclude(ran.result, { status: "refused", missing: true });
  });
});
