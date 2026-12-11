/**
 * Random filesystem trees on disk: what a backup reserves (`archiveTally` over `Walks.measure`)
 * against what the worker's `backup` writes. The archive never outgrows its reservation and falls
 * short of it only by what a hard-linked file may be charged for links it does not need.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as Walks from "#host/Walks.ts";

import { zstdBound } from "./Codecs.ts";
import { archiveTally } from "./Tar.ts";
import { Rng } from "./TestFuzz.ts";
import { put, scratch } from "./TestTrees.ts";
import { backup } from "./Volume.ts";

const BLOCK = 512;

const segment = (rng: Rng) =>
  rng.pick(["a", "région", "x".repeat(rng.pick([1, 50, 99, 100, 101, 154, 155, 156, 200, 255]))]);

/** A tree being grown at `root`: its folders so far, and the names its linked files took. */
interface Growing {
  readonly root: string;
  readonly rng: Rng;
  readonly dirs: Array<string>;
  linkedNames: number;
}

/** A name in `dir` that nothing has yet. */
const freshPath = (tree: Growing, dir: string) => {
  for (;;) {
    const name = `${segment(tree.rng)}${tree.rng.int(1000)}`.slice(-255);
    const path = dir === "" ? name : `${dir}/${name}`;
    if (!NodeFS.existsSync(NodePath.join(tree.root, path))) return path;
  }
};

/** A file of a few sizes, sparse ones too: a few blocks on disk, their whole length archived. */
const addFile = (tree: Growing, path: string) => {
  if (tree.rng.chance(0.25)) {
    const fd = NodeFS.openSync(NodePath.join(tree.root, path), "w");
    NodeFS.ftruncateSync(fd, tree.rng.pick([1, 64 * 1024, 1024 * 1024]));
    NodeFS.closeSync(fd);
    return;
  }
  put(tree.root, path, Buffer.alloc(tree.rng.pick([0, 1, 511, 512, 513, 4096, 20_000]), 7));
};

/** A file with several names, some past the header's 100 bytes. */
const addLinked = (tree: Growing, path: string) => {
  if (Buffer.byteLength(path) > 500) return;
  const full = NodePath.join(tree.root, path);
  put(tree.root, path, Buffer.alloc(tree.rng.pick([0, 9000]), 1));
  tree.linkedNames += 1;
  for (let copy = tree.rng.int(4); copy >= 0; copy--) {
    const other = freshPath(tree, tree.rng.pick(tree.dirs));
    if (Buffer.byteLength(other) > 500) continue;
    NodeFS.linkSync(full, NodePath.join(tree.root, other));
    tree.linkedNames += 1;
  }
};

/** Empty folders, nested past every header limit. */
const addNested = (tree: Growing, path: string) => {
  let nested = path;
  for (let level = tree.rng.int(12); level >= 0 && Buffer.byteLength(nested) < 2000; level--) {
    NodeFS.mkdirSync(NodePath.join(tree.root, nested));
    tree.dirs.push(nested);
    nested = `${nested}/${segment(tree.rng)}`;
  }
};

const ADDS: ReadonlyArray<(tree: Growing, path: string) => void> = [
  (tree, path) => {
    NodeFS.mkdirSync(NodePath.join(tree.root, path));
    tree.dirs.push(path);
  },
  addFile,
  addFile,
  (tree, path) =>
    NodeFS.symlinkSync(
      "t".repeat(tree.rng.pick([1, 99, 100, 101, 600, 4000])),
      NodePath.join(tree.root, path),
    ),
  addLinked,
  addNested,
];

/** A tree of random shape at `root`, from `seed`: how many names its linked files have. */
const randomTree = (root: string, seed: number) => {
  const tree: Growing = { root, rng: new Rng(seed), dirs: [""], linkedNames: 0 };
  NodeFS.mkdirSync(root, { recursive: true });
  for (let step = 0; step < 120; step++) {
    const path = freshPath(tree, tree.rng.pick(tree.dirs));
    if (Buffer.byteLength(NodePath.join(root, path)) > 3500) continue;
    tree.rng.pick(ADDS)(tree, path);
  }
  if (tree.rng.chance(0.5)) {
    const fifo = NodeChildProcess.spawnSync("mkfifo", [NodePath.join(root, "pipe")]);
    if (fifo.status !== 0) throw new Error("mkfifo failed");
  }
  return { linkedNames: tree.linkedNames };
};

/**
 * The tar the worker writes for `root` against what the walk reserved for it, and its compressed
 * archive held to zstd's bound of that reservation, as the host holds it.
 */
const measured = Effect.fn("measured")(function* (root: string) {
  const tally = archiveTally();
  const walked = yield* Walks.measure(root, undefined, tally.visit);
  assert.isUndefined(walked.unmeasured);
  const archive = NodePath.join(NodePath.dirname(root), "archive.tar.zst");
  const maxBytes = zstdBound(tally.bytes());
  yield* Effect.promise(() =>
    backup({ volume: root, archive, exclude: [], leaveOut: [], maxBytes, snapshot: null }),
  );
  assert.isAtMost(NodeFS.statSync(archive).size, maxBytes);
  const written = NodeZlib.zstdDecompressSync(NodeFS.readFileSync(archive)).byteLength;
  NodeFS.rmSync(archive);
  return { reserved: tally.bytes(), written };
});

/**
 * The most a name of a file with several names is charged beyond what it takes: its whole header
 * as a link to the longest name (paths here stay under 500 bytes), where it may take one block.
 */
const LINKED_SLACK = 4 * BLOCK;

describe("archiveTally random trees", () => {
  it.effect.each(Array.from({ length: 40 }, (_, index) => 0x5eed + index))(
    "never reserves less than the archive of random tree %i takes",
    (seed) =>
      Effect.gen(function* () {
        const root = NodePath.join(scratch(), "v");
        const { linkedNames } = randomTree(root, seed);
        const { reserved, written } = yield* measured(root);
        assert.isAtMost(written, reserved, `seed ${seed}: the archive outgrew its reservation`);
        assert.isAtMost(
          reserved - written,
          linkedNames * LINKED_SLACK,
          `seed ${seed}: reserved ${reserved} for an archive of ${written}`,
        );
      }),
  );
});
