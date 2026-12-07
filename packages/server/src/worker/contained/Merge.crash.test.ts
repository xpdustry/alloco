/**
 * A worker killed in the middle of an extraction's merge (its deadline, the OOM killer, a reboot)
 * leaves the destination half-merged and the staging holding what it swapped out. The next job
 * on the volume sweeps leftovers first: it must put the destination back as it was before it
 * removes anything, whichever move the kill landed on, even when a kill lands in that undo too.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";

import { sweep } from "./Leftovers.ts";
import { put, TEST_KEY, TEST_SWEEP, tree } from "./TestTrees.ts";
import { Root } from "./Tree.ts";

const STAGING = ".alloco-extract-op";
const HERE = import.meta.dirname;

const withScratch = async <A>(run: (dir: string) => Promise<A>): Promise<A> => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "alloco-contained-"));
  try {
    return await run(dir);
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
};

/** `out` as the owner keeps it, and a staging that swaps some of it, merges into a folder and adds. */
const volumeIn = (dir: string) => {
  const root = NodePath.join(dir, "v");
  for (let i = 0; i < 4; i += 1) put(root, `out/f${i}`, `old ${i}`);
  put(root, "out/dir/kept", "old kept");
  for (let i = 0; i < 4; i += 1) put(root, `${STAGING}/f${i}`, `new ${i}`);
  put(root, `${STAGING}/dir/added`, "new added");
  put(root, `${STAGING}/g`, "new g");
  return root;
};

interface Killed {
  readonly status: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stderr: string;
}

/**
 * Runs `call` in a child that SIGKILLs itself at its `kill`th rename, before it renames or right
 * after: what a kill leaves on disk, nothing caught or cleaned in between.
 */
const killedAt = (root: string, call: string, kill: number, after: boolean): Promise<Killed> =>
  new Promise((resolve, reject) => {
    const script = `
    import { mergeInto } from ${JSON.stringify(NodePath.join(HERE, "Extract.ts"))};
    import { recover } from ${JSON.stringify(NodePath.join(HERE, "MergeJournal.ts"))};
    import { Root } from ${JSON.stringify(NodePath.join(HERE, "Tree.ts"))};
    const root = Root.open(process.argv[1]);
    let calls = 0;
    const rename = (from, to, flags) => {
      calls += 1;
      if (calls === ${kill} && !${after}) process.kill(process.pid, "SIGKILL");
      root.rename(from, to, flags);
      if (calls === ${kill} && ${after}) process.kill(process.pid, "SIGKILL");
    };
    ${call};
    process.exit(3);`;
    const child = NodeChildProcess.spawn(
      process.execPath,
      ["--no-warnings", "--input-type=module", "-e", script, root],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.once("error", reject);
    child.once("close", (status, signal) => resolve({ status, signal, stderr }));
  });

/** `dir/added`, `f0` to `f3` and `g`. */
const MOVES = 6;
const KEY = `Buffer.from(${JSON.stringify(TEST_KEY.toString("hex"))}, "hex")`;
const MERGE = `mergeInto(root, ${JSON.stringify(STAGING)}, "out", { replace: true, key: ${KEY}, rename })`;
const RECOVER = `recover(root, ${JSON.stringify(STAGING)}, "alloco-unrestored-op", { key: ${KEY}, keep: [] }, rename)`;

/** What the next job on the volume does first, under the volume's key unless told another. */
const nextJob = (root: string, key = TEST_KEY) => {
  const pinned = Root.open(root);
  try {
    sweep(pinned, { ...TEST_SWEEP, key });
  } finally {
    pinned.close();
  }
};

/** `out` as the owner keeps it, and a staging that only adds: all a no-replace merge may move. */
const addingIn = (dir: string) => {
  const root = NodePath.join(dir, "v");
  put(root, "out/kept", "old kept");
  put(root, "out/dir/kept", "old kept");
  put(root, `${STAGING}/dir/added`, "new added");
  for (const name of ["a", "b", "c"]) put(root, `${STAGING}/${name}`, `new ${name}`);
  return root;
};

/** `a`, `b`, `c`, then `dir/added`. */
const ADDS = 4;
const ADD = `mergeInto(root, ${JSON.stringify(STAGING)}, "out", { replace: false, key: ${KEY}, rename })`;

/** Move numbers 1 to `count`: one row each, as every kill is a real process killed. */
const moves = (count: number) => Array.from({ length: count }, (_, index) => index + 1);

describe.concurrent("A merge killed half-way", () => {
  it.each(moves(MOVES))(
    "is moved back by the next job's sweep, the kill landing on move %i",
    async (kill) => {
      await Promise.all(
        [false, true].map((after) =>
          withScratch(async (dir) => {
            const root = volumeIn(dir);
            const original = tree(NodePath.join(root, "out"));
            const ran = await killedAt(root, MERGE, kill, after);
            assert.strictEqual(ran.signal, "SIGKILL", `kill ${kill}: ${ran.stderr}`);
            nextJob(root);
            assert.deepStrictEqual(tree(NodePath.join(root, "out")), original, `kill ${kill}`);
            assert.deepStrictEqual(NodeFS.readdirSync(root).toSorted(), ["out"], `kill ${kill}`);
          }),
        ),
      );
    },
  );

  // One row per pair: the merge killed at a move, then the undo killed at one of its own.
  it.each(moves(MOVES).flatMap((kill) => moves(kill).map((again) => [kill, again] as const)))(
    "is moved back even when a kill lands in the undo too, the merge killed at move %i, the undo at %i",
    async (kill, again) => {
      await withScratch(async (dir) => {
        const root = volumeIn(dir);
        const original = tree(NodePath.join(root, "out"));
        const first = await killedAt(root, MERGE, kill, true);
        assert.strictEqual(first.signal, "SIGKILL", first.stderr);
        const undone = await killedAt(root, RECOVER, again, again % 2 === 0);
        // Fewer moves to undo than the kill's index ends the undo without one.
        assert.include(["SIGKILL", null], undone.signal, undone.stderr);
        nextJob(root);
        const at = `merge killed at ${kill}, undo at ${again}`;
        assert.deepStrictEqual(tree(NodePath.join(root, "out")), original, at);
        assert.deepStrictEqual(NodeFS.readdirSync(root).toSorted(), ["out"], at);
      });
    },
  );

  it.each(moves(ADDS))(
    "is moved back under its volume's key when it may replace nothing, the kill landing on move %i",
    async (kill) => {
      await Promise.all(
        [false, true].map((after) =>
          withScratch(async (dir) => {
            const root = addingIn(dir);
            const original = tree(NodePath.join(root, "out"));
            const ran = await killedAt(root, ADD, kill, after);
            assert.strictEqual(ran.signal, "SIGKILL", ran.stderr);
            nextJob(root);
            assert.deepStrictEqual(tree(NodePath.join(root, "out")), original, `kill ${kill}`);
            assert.deepStrictEqual(NodeFS.readdirSync(root).toSorted(), ["out"], `kill ${kill}`);
          }),
        ),
      );
    },
  );

  it("keeps what moved in when the sweep holds another volume's key", async () => {
    await withScratch(async (dir) => {
      // Another volume's key proves nothing: what moved in stays, the rest is swept.
      const root = addingIn(dir);
      const original = tree(NodePath.join(root, "out"));
      const ran = await killedAt(root, ADD, 3, true);
      assert.strictEqual(ran.signal, "SIGKILL", ran.stderr);
      nextJob(root, Buffer.alloc(32, 9));
      assert.deepStrictEqual(tree(NodePath.join(root, "out")), {
        ...original,
        a: "new a",
        b: "new b",
        c: "new c",
      });
      assert.deepStrictEqual(NodeFS.readdirSync(root).toSorted(), ["out"]);
    });
  });

  it("stays merged once it finished, and the sweep takes only what it replaced", async () => {
    await withScratch(async (dir) => {
      const root = volumeIn(dir);
      const original = tree(NodePath.join(root, "out"));
      const ran = await killedAt(root, MERGE, 99, false);
      assert.strictEqual(ran.status, 3, ran.stderr);
      nextJob(root);
      assert.notDeepEqual(tree(NodePath.join(root, "out")), original);
      assert.strictEqual(NodeFS.readFileSync(NodePath.join(root, "out/f0"), "utf8"), "new 0");
      assert.deepStrictEqual(NodeFS.readdirSync(root).toSorted(), ["out"]);
    });
  });
});
