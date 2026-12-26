import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import { zstdBound } from "@alloco/worker/Codecs.ts";
import { archiveTally } from "@alloco/worker/Tar.ts";
import { backup } from "@alloco/worker/VolumeArchiveJobs.ts";
import { assert } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as Walks from "./DirectoryWalks.ts";

/**
 * The tar the worker writes for `root` against what the walk reserved for it, and its compressed
 * archive held to zstd's bound of that reservation, as the host holds it.
 */
export const measured = Effect.fn("measured")(function* (root: string) {
  const tally = archiveTally();
  const walked = yield* Walks.measure(root, undefined, tally.visit);
  assert.isUndefined(walked.unmeasured);
  const archive = NodePath.join(NodePath.dirname(root), "archive.tar.zst");
  const maxBytes = zstdBound(tally.bytes());
  yield* Effect.promise(() =>
    backup({
      volume: root,
      archive,
      exclude: [],
      leaveOut: [],
      maxBytes,
      maxReadBytes: null,
      snapshot: null,
    }),
  );
  assert.isAtMost(NodeFS.statSync(archive).size, maxBytes);
  const written = NodeZlib.zstdDecompressSync(NodeFS.readFileSync(archive)).byteLength;
  NodeFS.rmSync(archive);
  return { reserved: tally.bytes(), written };
});
