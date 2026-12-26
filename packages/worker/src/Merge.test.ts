/**
 * An extraction's last step, moving the staging into place, is all or nothing: whatever stops it
 * once entries moved, they move back and what they replaced comes back, and the failure is not
 * reported as a refusal (which promises nothing was written).
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";

import { extract, mergeInto } from "./Extract.ts";
import { RENAME_EXCHANGE, RENAME_NOREPLACE } from "./Libc.ts";
import { Root } from "./SafeDirectoryTree.ts";
import { modeOf, put, scratch, tarOf, tree } from "./TestTrees.ts";
import { DiskFull, Refused } from "./WorkerRefusals.ts";

const STAGING = ".alloco-extract-op";

/** A volume whose `out` holds what a merge must leave alone or put back. */
const volume = () => {
  const root = NodePath.join(scratch(), "v");
  put(root, "out/keep/file", "kept");
  put(root, "out/f", "old f");
  put(root, "out/pre/x", "old");
  NodeFS.symlinkSync("pre", NodePath.join(root, "out/dl"));
  return root;
};

/** A staging as an extraction leaves it: its entries landed, with their final modes. */
const staged = (root: string) => {
  put(root, `${STAGING}/a-dir/one`, "1");
  put(root, `${STAGING}/a-dir/two`, "2");
  NodeFS.chmodSync(NodePath.join(root, STAGING, "a-dir"), 0o750);
  put(root, `${STAGING}/dl`, "replaces a symlink");
  put(root, `${STAGING}/f`, "new f");
  put(root, `${STAGING}/pre/new`, "new");
  put(root, `${STAGING}/zz`, "last");
};

const enospc = (code: "EDQUOT" | "EPERM") =>
  Object.assign(new Error(`rename: ${code}`), { code, syscall: "renameat2" });

/** Runs the merge, `fail` deciding, call by call, whether a rename throws instead of renaming. */
const mergeWith = (root: string, fail: (call: number, flags: number) => unknown) => {
  const pinned = Root.open(root);
  let call = 0;
  try {
    return mergeInto(pinned, STAGING, "out", {
      replace: true,
      rename: (from, to, flags) => {
        call += 1;
        const failure = fail(call, flags);
        if (failure !== undefined) throw failure;
        pinned.rename(from, to, flags);
      },
    });
  } finally {
    pinned.close();
  }
};

describe("Extract's merge", () => {
  it("moves everything back and puts back what it replaced when a quota stops it half-way", () => {
    const root = volume();
    staged(root);
    const before = tree(NodePath.join(root, "out"));
    const stagedBefore = tree(NodePath.join(root, STAGING));
    const stopped = mergeWith(root, (call) => (call === 4 ? enospc("EDQUOT") : undefined));
    assert.instanceOf(stopped?.error, DiskFull);
    assert.isFalse(stopped?.kept);
    assert.deepStrictEqual(tree(NodePath.join(root, "out")), before);
    assert.deepStrictEqual(tree(NodePath.join(root, STAGING)), stagedBefore);
  });

  it("is a failure, not a refusal, when the destination changes after the first move", () => {
    const root = NodePath.join(scratch(), "v");
    put(root, "out/zz-existing", "old contents");
    for (let i = 0; i < 300; i += 1) put(root, `${STAGING}/a-dir/f${i}`, "new");
    put(root, `${STAGING}/zz-existing`, "new contents");
    put(root, `${STAGING}/zzz-late`, "late");
    const before = tree(NodePath.join(root, "out"));
    // Another process makes `zzz-late` a directory once the first entry moved: the kernel itself
    // refuses the move onto it (RENAME_NOREPLACE), as the audit's racing process made it.
    const late = NodePath.join(root, "out/zzz-late/inner");
    const stopped = mergeWith(root, (call) => {
      if (call === 2) NodeFS.mkdirSync(late, { recursive: true });
      return undefined;
    });
    assert.notInstanceOf(stopped?.error, Refused);
    assert.include(String(stopped?.error), "zzz-late: file already exists");
    assert.include(String(stopped?.error), "No archive contents were saved");
    assert.deepStrictEqual(tree(NodePath.join(root, "out")), {
      ...before,
      "zzz-late": "/",
      "zzz-late/inner": "/",
    });
  });

  it("keeps what it replaced where no sweep removes it when even moving back fails", () => {
    const root = volume();
    staged(root);
    const stopped = mergeWith(root, (call, flags) =>
      call === 5
        ? enospc("EDQUOT")
        : call > 5 && flags === RENAME_EXCHANGE
          ? enospc("EPERM")
          : undefined,
    );
    assert.isTrue(stopped?.kept);
    assert.notInstanceOf(stopped?.error, Refused);
    assert.notInstanceOf(stopped?.error, DiskFull);
    assert.include(String(stopped?.error), "could not restore");
    assert.include(String(stopped?.error), "alloco-unrestored-op");
    assert.isFalse(NodeFS.existsSync(NodePath.join(root, STAGING)));
    const kept = tree(NodePath.join(root, "alloco-unrestored-op"));
    assert.strictEqual(kept["f"], "old f");
  });

  it("claims no kept originals when only an added item cannot be moved back", () => {
    const root = volume();
    staged(root);
    const before = tree(NodePath.join(root, "out"));
    const stopped = mergeWith(root, (call, flags) =>
      call === 5
        ? enospc("EDQUOT")
        : call > 5 && flags === RENAME_NOREPLACE
          ? enospc("EPERM")
          : undefined,
    );
    assert.isFalse(stopped?.kept);
    assert.include(String(stopped?.error), "could not take back");
    assert.include(String(stopped?.error), "Existing items are as they were");
    assert.notInclude(String(stopped?.error), "original");
    assert.deepInclude(tree(NodePath.join(root, "out")), before);
    assert.isEmpty(NodeFS.readdirSync(root).filter((name) => name.includes("unrestored")));
  });

  it("refuses, before anything moves, a staged file where a directory is", async () => {
    const root = volume();
    put(root, "a.tar", await tarOf({ name: "new", content: "n" }, { name: "pre", content: "x" }));
    const before = tree(root);
    const error = await extract({
      exclude: [],
      replace: true,
      volume: root,
      archive: "a.tar",
      into: "out",
      staging: STAGING,
      room: null,
      shared: false,
    }).catch((thrown: unknown) => thrown);
    assert.instanceOf(error, Refused);
    assert.deepStrictEqual(tree(root), before);
  });

  it("lands every directory with its own mode, open to its owner, never the staging's", async () => {
    const root = volume();
    put(
      root,
      "a.tar",
      await tarOf(
        { name: "locked/", mode: 0o000 },
        { name: "locked/inner/", mode: 0o555 },
        { name: "locked/inner/f", content: "x" },
        { name: "zip-style/", mode: 0o600 },
        { name: "group/", mode: 0o750 },
        { name: "pre/", mode: 0o700 },
      ),
    );
    NodeFS.chmodSync(NodePath.join(root, "out/pre"), 0o755);
    await extract({
      exclude: [],
      replace: true,
      volume: root,
      archive: "a.tar",
      into: "out",
      staging: STAGING,
      room: null,
      shared: false,
    });
    const out = NodePath.join(root, "out");
    assert.strictEqual(modeOf(NodePath.join(out, "locked")), 0o700);
    assert.strictEqual(modeOf(NodePath.join(out, "locked/inner")), 0o755);
    assert.strictEqual(modeOf(NodePath.join(out, "zip-style")), 0o700);
    assert.strictEqual(modeOf(NodePath.join(out, "group")), 0o750);
    assert.strictEqual(modeOf(NodePath.join(out, "pre")), 0o755);
    assert.deepStrictEqual(
      NodeFS.readdirSync(root).filter((name) => name.startsWith(".alloco-")),
      [],
    );
  });
});
