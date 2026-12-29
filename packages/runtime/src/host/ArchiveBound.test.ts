/**
 * What a backup reserves for its archive, the worker's `archiveTally` over this host's walk, against
 * what the worker's `backup` writes. An archive larger than its reservation fails the backup.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import { zstdBound } from "@alloco/worker/Codecs.ts";
import { archiveTally } from "@alloco/worker/Tar.ts";
import { put, Rng, scratch } from "@alloco/worker/TestTrees.ts";
import { backup } from "@alloco/worker/VolumeArchiveJobs.ts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as Walks from "./DirectoryWalks.ts";

const reserve = Effect.fnUntraced(function* (volume: string) {
  const tally = archiveTally();
  yield* Walks.measure(volume, undefined, tally.visit);
  const archive = NodePath.join(NodePath.dirname(volume), "archive.tar.zst");
  const maxBytes = zstdBound(tally.bytes());
  const job = { volume, archive, exclude: [], leaveOut: [], maxBytes };
  const run = () => backup({ ...job, maxReadBytes: null, snapshot: null });
  return { reserved: tally.bytes(), archive, run };
});

const LINKED_NAMES = 5;
/** The most a further name of a linked file is charged beyond the one block it may take. */
const LINKED_SLACK = 4 * 512;

/** Folders, files, sparse files, links and long names, at random. */
const grow = (root: string, seed: number) => {
  const rng = new Rng(seed);
  const dirs = [root];
  let linked = 0;
  NodeFS.mkdirSync(root, { recursive: true });
  NodeChildProcess.execFileSync("mkfifo", [NodePath.join(root, "pipe")]);
  for (let step = 0; step < 120; step++) {
    const stem = rng.pick(["a", "région", "x".repeat(rng.pick([1, 50, 99, 100, 101, 155, 240]))]);
    const path = NodePath.join(rng.pick(dirs), `${stem}${step}`);
    const kind = rng.int(5);
    if (kind === 0 && Buffer.byteLength(path) < 2000) {
      NodeFS.mkdirSync(path);
      dirs.push(path);
    } else if (kind === 1) {
      NodeFS.symlinkSync("t".repeat(rng.pick([1, 99, 100, 101, 600, 4000])), path);
    } else if (kind === 2 && Buffer.byteLength(path) < 400) {
      NodeFS.writeFileSync(path, Buffer.alloc(rng.pick([0, 9000]), 1));
      for (let copy = 0; copy < LINKED_NAMES; copy++) NodeFS.linkSync(path, `${path}-${copy}`);
      linked += LINKED_NAMES + 1;
    } else {
      NodeFS.writeFileSync(path, Buffer.alloc(rng.pick([0, 1, 511, 512, 513, 20_000]), 7));
      if (rng.chance(0.25)) NodeFS.truncateSync(path, rng.pick([1, 64 * 1024, 1024 * 1024]));
    }
  }
  return linked;
};

it.effect.each([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])(
  "reserves what the archive of random tree %i takes, and little more for its linked files",
  (seed) =>
    Effect.gen(function* () {
      const root = NodePath.join(scratch(), "v");
      const linked = grow(root, seed);
      const { reserved, archive, run } = yield* reserve(root);
      yield* Effect.promise(run);
      const written = NodeZlib.zstdDecompressSync(NodeFS.readFileSync(archive)).byteLength;
      assert.isAtMost(written, reserved, "the archive outgrew its reservation");
      assert.isAtMost(reserved - written, linked * LINKED_SLACK);
    }),
);

it.effect("measures a name that is not UTF-8, which the backup then refuses", () =>
  Effect.gen(function* () {
    const root = NodePath.join(scratch(), "v");
    put(root, "level.dat", "x");
    NodeFS.writeFileSync(Buffer.concat([Buffer.from(`${root}/`), Buffer.from([0x63, 0xe9])]), "y");
    const { run } = yield* reserve(root);
    const failed = yield* Effect.flip(Effect.tryPromise({ try: run, catch: String }));
    assert.include(failed, "not UTF-8");
  }),
);
