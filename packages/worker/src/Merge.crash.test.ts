/**
 * A worker killed in the middle of an extraction's merge (its deadline, the OOM killer, a reboot)
 * leaves the destination partly unpacked. Wherever the kill lands, every original is still in its
 * place or in a folder people can open, and the next file jobs work.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";

import { put, runJob, tarOf, tree } from "./TestTrees.ts";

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
    import { Root } from ${JSON.stringify(NodePath.join(HERE, "SafeDirectoryTree.ts"))};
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
    const child = NodeChildProcess.spawn(process.execPath, ["-e", script, root], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.once("error", reject);
    child.once("close", (status, signal) => resolve({ status, signal, stderr }));
  });

/** The new name, `dir/added`, `f0` to `f3`, `g`, then the first name again. */
const RENAMES = 8;
const VISIBLE = "alloco-unrestored-op";
const merging = (replace: boolean) =>
  `mergeInto(root, ${JSON.stringify(STAGING)}, "out", { replace: ${replace}, rename })`;

const removing = (volume: string) => {
  put(volume, "gone", "gone");
  return runJob("remove", { volume, path: "gone", exclude: [] });
};

const extracting = async (volume: string) => {
  const names = ["f0", "f1", "f2", "f3", "dir/added", "g"];
  put(volume, "a.tar", await tarOf(...names.map((name) => ({ name, content: `again ${name}` }))));
  return runJob("extract", {
    volume,
    archive: "a.tar",
    into: "out",
    staging: ".alloco-extract-again",
    room: null,
    shared: false,
    exclude: [],
    replace: true,
  });
};

const reserved = (root: string) =>
  NodeFS.readdirSync(root).filter((name) => name.startsWith(".alloco-"));

/** One row each, as every kill is a real process killed. */
const kills = (count: number) =>
  Array.from({ length: count }, (_, index) => index + 1).flatMap((kill) =>
    [false, true].map((after) => [kill, after ? "after" : "before"] as const),
  );

describe.concurrent("A merge killed half-way", () => {
  it.each(kills(RENAMES))(
    "loses no original and blocks no later job, killed at rename %i, %s it",
    async (kill, when) => {
      await withScratch(async (dir) => {
        const root = volumeIn(dir);
        const ran = await killedAt(root, merging(true), kill, when === "after");
        assert.strictEqual(ran.signal, "SIGKILL", ran.stderr);
        // A server may lock the folder before anyone looks.
        const out = NodePath.join(root, "out");
        NodeFS.chmodSync(out, 0);
        const next = await removing(root);
        assert.strictEqual(next.code, 0, next.line);
        NodeFS.chmodSync(out, 0o700);
        assert.deepStrictEqual(reserved(root), []);
        const left = tree(root);
        assert.strictEqual(left["out/dir/kept"], "old kept");
        // Once every item is replaced the merge is done, so its originals may go.
        const finished = kill === RENAMES;
        for (const name of ["f0", "f1", "f2", "f3"]) {
          const found = [left[`out/${name}`], left[`${VISIBLE}/${name}`]];
          if (finished) assert.include(found, `new ${name.slice(1)}`);
          else assert.include(found, `old ${name.slice(1)}`, name);
        }
        const again = await extracting(root);
        assert.strictEqual(again.code, 0, again.line);
        assert.strictEqual(tree(root)["out/f0"], "again f0");
        assert.deepStrictEqual(reserved(root), []);
      });
    },
  );

  /** `a`, `b`, `c`, then `dir/added`. */
  it.each(kills(4))(
    "leaves no folder when it only added, killed at move %i, %s it",
    async (kill, when) => {
      await withScratch(async (dir) => {
        const root = addingIn(dir);
        const ran = await killedAt(root, merging(false), kill, when === "after");
        assert.strictEqual(ran.signal, "SIGKILL", ran.stderr);
        assert.strictEqual((await removing(root)).code, 0);
        assert.deepStrictEqual(NodeFS.readdirSync(root), ["out"]);
        const left = tree(root);
        assert.deepStrictEqual([left["out/kept"], left["out/dir/kept"]], ["old kept", "old kept"]);
      });
    },
  );
});

/** `out` as the owner keeps it, and a staging that only adds: all a no-replace merge may move. */
const addingIn = (dir: string) => {
  const root = NodePath.join(dir, "v");
  put(root, "out/kept", "old kept");
  put(root, "out/dir/kept", "old kept");
  put(root, `${STAGING}/dir/added`, "new added");
  for (const name of ["a", "b", "c"]) put(root, `${STAGING}/${name}`, `new ${name}`);
  return root;
};
