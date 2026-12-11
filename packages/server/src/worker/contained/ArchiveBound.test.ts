/**
 * What a backup reserves for its archive (`archiveTally` over the volume's walk) against what the
 * worker's own `backup` writes: per entry, `entryBytes` is what tar-stream emits; for these trees,
 * on a real filesystem, the reservation is exact. Random trees: `ArchiveBound.property.test.ts`.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TarStream from "tar-stream";

import * as Walks from "#host/Walks.ts";

import type { Entry } from "./Check.ts";
import { bytesOf, zstdBound } from "./Codecs.ts";
import { archiveTally, END_BYTES, entryBytes, headerOf, pathShape, writeEntry } from "./Tar.ts";
import { Rng } from "./TestFuzz.ts";
import { put, scratch } from "./TestTrees.ts";
import { backup } from "./Volume.ts";

/** What tar-stream writes for `entry` alone, its end left out. */
const packed = async (entry: Entry, name: string, link: string) => {
  const pack = TarStream.pack();
  const reading = (async () => {
    let bytes = 0;
    for await (const chunk of bytesOf(pack)) bytes += chunk.byteLength;
    return bytes;
  })();
  const contents = entry.kind === "regular file" ? [new Uint8Array(entry.size)] : [];
  await writeEntry(pack, headerOf(entry, name, link), contents);
  pack.finalize();
  return (await reading) - END_BYTES;
};

const KINDS: ReadonlyArray<Entry["kind"]> = [
  "directory",
  "regular file",
  "symlink",
  "hard link",
  "FIFO",
];

/** A name of `length` characters: ASCII or not, slashes where tar-stream may split it. */
const nameOf = (rng: Rng, length: number) => {
  const letters = rng.chance(0.15) ? ["a", "é", "z", "名"] : ["a", "b", "z", "0"];
  let name = "";
  while (name.length < length) {
    name += rng.chance(0.08) ? "/" : rng.pick(letters);
  }
  return name.replaceAll(/\/+/gu, "/");
};

describe("entryBytes", () => {
  it("is what tar-stream writes for every kind, name, link and owner", async () => {
    const rng = new Rng(0x7a12);
    const lengths = [0, 1, 98, 99, 100, 101, 154, 155, 156, 254, 255, 256, 257, 400, 1000, 4000];
    for (let index = 0; index < 200; index++) {
      const kind = rng.pick(KINDS);
      const body = nameOf(rng, rng.chance(0.5) ? rng.pick(lengths) : rng.int(600));
      const name = `./${body}`;
      const linkLength = rng.chance(0.5) ? rng.pick(lengths) : rng.int(600);
      const link = kind === "symlink" || kind === "hard link" ? nameOf(rng, linkLength) : "";
      const owner = () => rng.pick([0, 1000, 262_143, 262_144, 165_536, 4_294_967_294]);
      const entry: Entry = {
        name: body,
        kind,
        mode: 0o644,
        uid: owner(),
        gid: owner(),
        size: kind === "regular file" ? rng.pick([0, 1, 511, 512, 513, 70_000]) : 0,
        link,
        mtime: new Date(1_700_000_000_000),
      };
      const header = headerOf(entry, name, link);
      const expected = await packed(entry, name, link);
      const sized = entryBytes({
        kind,
        path: pathShape(Buffer.from(header.name)),
        linkBytes: Buffer.byteLength(header.linkname ?? ""),
        size: header.size ?? 0,
        uid: entry.uid,
        gid: entry.gid,
      });
      assert.strictEqual(sized, expected, `${kind} ${JSON.stringify(header)}`);
    }
  });
});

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

describe("archiveTally", () => {
  it.effect("reserves exactly what an ordinary tree's archive takes", () =>
    Effect.gen(function* () {
      const root = NodePath.join(scratch(), "v");
      for (let index = 0; index < 20; index++) {
        put(root, `world/region/r.${index}.mca`, Buffer.alloc(5000 + index, 1));
      }
      put(root, "server.properties", "motd=hi\n");
      const { reserved, written } = yield* measured(root);
      assert.strictEqual(reserved, written);
    }),
  );

  it.effect("reserves exactly what a tree of hard-linked snapshots takes", () =>
    Effect.gen(function* () {
      const root = NodePath.join(scratch(), "v");
      for (let index = 0; index < 30; index++) {
        put(root, `world/region/r.${index}.mca`, Buffer.alloc(8192, 1));
        for (let copy = 1; copy <= 5; copy++) {
          NodeFS.mkdirSync(NodePath.join(root, `snapshots/${copy}/region`), { recursive: true });
          NodeFS.linkSync(
            NodePath.join(root, `world/region/r.${index}.mca`),
            NodePath.join(root, `snapshots/${copy}/region/r.${index}.mca`),
          );
        }
      }
      // Every name is short: each costs one header, as reserved.
      const { reserved, written } = yield* measured(root);
      assert.strictEqual(reserved, written);
    }),
  );

  it.effect("reserves exactly what empty folders and links under paths past 500 bytes take", () =>
    Effect.gen(function* () {
      const root = NodePath.join(scratch(), "v");
      for (let index = 0; index < 10; index++) {
        const dir = NodePath.join(
          root,
          `${index}`,
          "a".repeat(200),
          "b".repeat(200),
          "c".repeat(200),
        );
        NodeFS.mkdirSync(dir, { recursive: true });
        for (let leaf = 0; leaf < 10; leaf++)
          NodeFS.symlinkSync("x", NodePath.join(dir, `l${leaf}`));
      }
      const { reserved, written } = yield* measured(root);
      assert.strictEqual(reserved, written);
    }),
  );

  it.effect("sizes a name that is not UTF-8 without failing, and the backup refuses it", () =>
    Effect.gen(function* () {
      const root = NodePath.join(scratch(), "v");
      put(root, "level.dat", "x");
      NodeFS.writeFileSync(
        Buffer.concat([Buffer.from(`${root}/`), Buffer.from([0x63, 0xe9])]),
        "y",
      );
      const tally = archiveTally();
      yield* Walks.measure(root, undefined, tally.visit);
      const archive = NodePath.join(NodePath.dirname(root), "archive.tar");
      const failed = yield* Effect.promise(() =>
        backup({
          volume: root,
          archive,
          exclude: [],
          leaveOut: [],
          maxBytes: tally.bytes(),
          snapshot: null,
        })
          .then(() => "")
          .catch((error: unknown) => (error instanceof Error ? error.message : String(error))),
      );
      assert.include(failed, "not UTF-8");
    }),
  );
});
