/**
 * Every walk alloco's own process makes over a tree a server controls, over the shapes a server
 * can make: a chain of folders deeper than any bound and a folder wider than one. Each must end,
 * hold few descriptors while it runs, and leave none open; a measurement that stops short says
 * why instead of reporting a smaller volume.
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePathLayer from "@effect/platform-node/NodePath";
import { assert, describe, it, onTestFinished } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";

import * as Host from "./Host.ts";
import * as Walks from "./Walks.ts";

/** A fresh directory, removed once the test ends. */
const scratch = () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "alloco-walks-"));
  onTestFinished(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

/** A chain `d/d/d/…` `depth` folders deep below `root`, a file at its bottom. */
const chain = (root: string, depth: number) => {
  const bottom = NodePath.join(root, ...Array.from({ length: depth }, () => "d"));
  NodeFS.mkdirSync(bottom, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(bottom, "last"), "x");
};

/** One folder of `count` empty files below `root`, and a name that is not UTF-8. */
const wide = (root: string, count: number) => {
  NodeFS.mkdirSync(root, { recursive: true });
  for (let i = 0; i < count; i += 1) {
    NodeFS.writeFileSync(NodePath.join(root, `f${String(i).padStart(6, "0")}`), "");
  }
  NodeFS.writeFileSync(Buffer.concat([Buffer.from(`${root}/`), Buffer.from([0x62, 0xff])]), "");
};

const openFds = () => NodeFS.readdirSync("/proc/self/fd").length;

/** Runs `walk`, counting the descriptors open at every yield between two of its batches. */
const sampled = Effect.fn("Walks.test.sampled")(function* <A, E>(walk: Effect.Effect<A, E>) {
  const before = openFds();
  let peak = before;
  const sample = Effect.sync(() => {
    peak = Math.max(peak, openFds());
  });
  const sampler = yield* sample.pipe(
    Effect.andThen(Effect.yieldNow),
    Effect.forever,
    Effect.forkChild,
  );
  const value = yield* walk;
  yield* Fiber.interrupt(sampler);
  return { value, held: peak - before, leaked: openFds() - before };
});

const SMALL: Walks.Limits = { depth: 16, entries: 500, ms: 60_000, batch: 8 };

const liveHost = Effect.map(
  Layer.build(Host.layer({}).pipe(Layer.provide([NodeFileSystem.layer, NodePathLayer.layer]))),
  Context.get(Host.Host),
);

describe("Bounded walks over a server's tree", () => {
  it.effect("measure a chain deeper than the bound: stopped, named, few descriptors", () =>
    Effect.gen(function* () {
      const root = scratch();
      chain(root, 300);
      const { value, held, leaked } = yield* sampled(Walks.measure(root, SMALL));
      assert.strictEqual(value.unmeasured?.reason, "depth");
      assert.strictEqual(value.unmeasured?.path, Array.from({ length: 16 }, () => "d").join("/"));
      // Two descriptors per open folder, the root's included: never one per level of the chain.
      assert.isAtMost(held, 2 * (SMALL.depth + 1));
      assert.strictEqual(leaked, 0);
    }),
  );

  it.effect("measure a folder wider than the bound: stopped, not under-reported", () =>
    Effect.gen(function* () {
      const root = scratch();
      wide(NodePath.join(root, "w"), 2000);
      const { value, held, leaked } = yield* sampled(Walks.measure(root, SMALL));
      assert.strictEqual(value.unmeasured?.reason, "entries");
      assert.isAtMost(held, 6);
      assert.strictEqual(leaked, 0);
    }),
  );

  it.effect("measure past its time: stopped, as time", () =>
    Effect.gen(function* () {
      const root = scratch();
      wide(NodePath.join(root, "w"), 100);
      const measured = yield* Walks.measure(root, { ...SMALL, entries: 10_000, ms: -1 });
      assert.strictEqual(measured.unmeasured?.reason, "time");
    }),
  );

  it.effect("measure within the bounds: every entry once, a hard link once, odd names too", () =>
    Effect.gen(function* () {
      const root = scratch();
      chain(NodePath.join(root, "c"), 10);
      wide(NodePath.join(root, "w"), 50);
      NodeFS.linkSync(NodePath.join(root, "w/f000000"), NodePath.join(root, "w/linked"));
      const measured = yield* Walks.measure(root, SMALL);
      assert.isUndefined(measured.unmeasured);
      // The root, c, 10 folders and the file below them, w and its 51 files; the link adds none.
      assert.strictEqual(measured.inodesUsed, 1 + 1 + 10 + 1 + 1 + 51);
    }),
  );

  it.effect(
    "clear a chain deeper than the bound, and a wide folder: all of it, few descriptors",
    () =>
      Effect.gen(function* () {
        const root = scratch();
        chain(NodePath.join(root, "c"), 300);
        wide(NodePath.join(root, "w"), 2000);
        const top = NodeFS.openSync(root, NodeFS.constants.O_RDONLY | NodeFS.constants.O_DIRECTORY);
        const { held, leaked } = yield* sampled(Walks.clear(top, root, SMALL));
        assert.deepStrictEqual(NodeFS.readdirSync(root), []);
        // One per open folder, and the one stream reading a batch of names.
        assert.isAtMost(held, SMALL.depth + 2);
        // The top is the caller's, closed by the walk.
        assert.strictEqual(leaked, -1);
      }),
  );

  it.effect("clear a deep chain beside whatever a server named like its flattening folders", () =>
    Effect.gen(function* () {
      const root = scratch();
      for (let n = 1; n <= 40; n += 1) {
        if (n % 3 === 0) NodeFS.writeFileSync(`${root}/.alloco-flat-${n}`, "");
        else if (n % 3 === 1) NodeFS.mkdirSync(`${root}/.alloco-flat-${n}/x`, { recursive: true });
        else NodeFS.symlinkSync("/", `${root}/.alloco-flat-${n}`);
      }
      chain(NodePath.join(root, "c"), 60);
      const top = NodeFS.openSync(root, NodeFS.constants.O_RDONLY | NodeFS.constants.O_DIRECTORY);
      yield* Walks.clear(top, root, SMALL);
      assert.deepStrictEqual(NodeFS.readdirSync(root), []);
    }),
  );

  it.effect("clear past the bound takes a fresh name for as long as the last one was taken", () =>
    Effect.gen(function* () {
      const root = scratch();
      chain(NodePath.join(root, "c"), SMALL.depth + 1);
      // Each name is taken just as it is handed out, whatever the walk removed before.
      const takers = [
        (path: string) => NodeFS.writeFileSync(path, ""),
        (path: string) => NodeFS.mkdirSync(`${path}/x`, { recursive: true }),
        (path: string) => NodeFS.symlinkSync("/", path),
      ];
      let asked = 0;
      const fresh = () => {
        asked += 1;
        const name = `flat-${asked}`;
        takers[asked - 1]?.(NodePath.join(root, name));
        return name;
      };
      const top = NodeFS.openSync(root, NodeFS.constants.O_RDONLY | NodeFS.constants.O_DIRECTORY);
      yield* Walks.clear(top, root, SMALL, fresh);
      assert.deepStrictEqual(NodeFS.readdirSync(root), []);
      assert.strictEqual(asked, 4, "three taken names, then a free one");
    }),
  );

  it.effect("list a folder wider than the bound: the first names in order, and more", () =>
    Effect.gen(function* () {
      const root = scratch();
      wide(root, 2000);
      const fd = NodeFS.openSync(root, NodeFS.constants.O_RDONLY | NodeFS.constants.O_DIRECTORY);
      const decode = (raw: Buffer) => {
        const text = raw.toString();
        return Buffer.from(text).equals(raw) ? text : undefined;
      };
      const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
      const first = yield* Walks.firstNames(fd, root, 3, decode, order, SMALL);
      NodeFS.closeSync(fd);
      // Past the bound, the first in order of the names read by then.
      assert.lengthOf(first.names, 3);
      assert.deepStrictEqual(first.names, first.names.toSorted());
      assert.isTrue(first.more);
      const all = NodeFS.openSync(root, NodeFS.constants.O_RDONLY | NodeFS.constants.O_DIRECTORY);
      const whole = yield* Walks.firstNames(all, root, 10, decode, order, {
        ...SMALL,
        entries: 10_000,
      });
      NodeFS.closeSync(all);
      assert.deepStrictEqual(
        whole.names,
        Array.from({ length: 10 }, (_, i) => `f00000${i}`),
      );
      assert.isTrue(whole.more);
    }),
  );

  it.effect("through the node's host, at its own bounds: a chain past 128 levels", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const host = yield* liveHost;
        const root = scratch();
        chain(NodePath.join(root, "volume"), Walks.MAX_WALK_DEPTH + 40);
        const usage = yield* host.walkDiskUsage(NodePath.join(root, "volume"), { maxAgeMs: 0 });
        assert.strictEqual(usage.unmeasured?.reason, "depth");
        const listed = yield* host.listDir(root, "volume", { limit: 10 });
        assert.deepStrictEqual(listed._tag === "listed" ? listed.entries.map((e) => e.name) : [], [
          "d",
        ]);
        // Names an older walk flattened into, made by the server beforehand.
        for (let n = 1; n <= 40; n += 1)
          NodeFS.writeFileSync(`${root}/volume/.alloco-flat-${n}`, "");
        const removed = yield* host.removeTreeAt(root, "volume");
        assert.strictEqual(removed, "removed");
        assert.deepStrictEqual(NodeFS.readdirSync(root), []);
      }),
    ),
  );
});
