/**
 * A worker killed while its extraction moves in (its deadline, the OOM killer, a reboot). Wherever
 * the kill lands, every original is in its place or in a folder a person finds, and the next file
 * jobs work.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";

import { assert, describe, it } from "@effect/vitest";

import { extract } from "./Extract.ts";
import { remove } from "./FileMutations.ts";
import { put, scratch, tarOf, tree } from "./TestTrees.ts";
import type { ExtractJob } from "./WorkerJobs.ts";

const VISIBLE = "alloco-unrestored-op";
const at = (file: string) => JSON.stringify(NodePath.join(import.meta.dirname, file));

/** Kills itself at its `kill`th rename, before it renames or right after. */
const killedAt = (job: ExtractJob, kill: number, when: string) => {
  const script = `
    import { extract } from ${at("Extract.ts")};
    import { Root } from ${at("SafeDirectoryTree.ts")};
    const rename = Root.prototype.rename;
    let calls = 0;
    Root.prototype.rename = function (...move) {
      calls += 1;
      if (calls === ${kill} && ${when === "before"}) process.kill(process.pid, "SIGKILL");
      rename.apply(this, move);
      if (calls === ${kill}) process.kill(process.pid, "SIGKILL");
    };
    await extract(${JSON.stringify(job)});`;
  const child = NodeChildProcess.spawn(NodeProcess.execPath, ["-e", script]);
  return new Promise((resolve) => child.once("close", (_, signal) => resolve(signal)));
};

const jobIn = (volume: string, replace: boolean): ExtractJob => ({
  volume,
  archive: "a.tar",
  into: "out",
  staging: ".alloco-extract-op",
  room: null,
  shared: false,
  exclude: [],
  replace,
});

const volumeOf = async (names: ReadonlyArray<string>, kept: ReadonlyArray<string>) => {
  const volume = NodePath.join(scratch(), "v");
  for (const name of kept) put(volume, `out/${name}`, `old ${name}`);
  put(volume, "a.tar", await tarOf(...names.map((name) => ({ name, content: `new ${name}` }))));
  return volume;
};

/** One row each, as every kill is a real process killed. */
const kills = (count: number) =>
  Array.from({ length: count }, (_, index) => index + 1).flatMap((kill) =>
    ["before", "after"].map((when) => [kill, when] as const),
  );

describe("An extraction killed while it moves in", () => {
  const replaced = ["f0", "f1", "f2"];

  /** The folder of the originals, then `dir/added`, the three files and `g`. */
  it.each(kills(6))("loses no original, killed at rename %i, %s it", async (kill, when) => {
    const volume = await volumeOf(["dir/added", ...replaced, "g"], ["dir/kept", ...replaced]);
    const signal = await killedAt(jobIn(volume, true), kill, when);
    assert.strictEqual(signal, "SIGKILL");
    remove({ volume, path: "nothing-there", exclude: [] });
    const left = tree(volume);
    assert.strictEqual(left["out/dir/kept"], "old dir/kept");
    for (const name of replaced) {
      assert.include([left[`out/${name}`], left[`${VISIBLE}/${name}`]], `old ${name}`);
    }
    await extract(jobIn(volume, true));
    const names = NodeFS.readdirSync(volume).filter((name) => name.startsWith(".alloco-"));
    assert.deepStrictEqual([tree(volume)["out/f0"], names], ["new f0", []]);
  });

  it.each(kills(3))(
    "leaves no folder when it only added, killed at move %i, %s it",
    async (kill, when) => {
      const volume = await volumeOf(["a", "b", "dir/added"], ["kept", "dir/kept"]);
      const signal = await killedAt(jobIn(volume, false), kill, when);
      assert.strictEqual(signal, "SIGKILL");
      remove({ volume, path: "a.tar", exclude: [] });
      assert.deepStrictEqual(NodeFS.readdirSync(volume), ["out"]);
      assert.deepInclude(tree(volume), { "out/kept": "old kept", "out/dir/kept": "old dir/kept" });
    },
  );
});
