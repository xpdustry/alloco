import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";

import { assert, describe, it } from "@effect/vitest";
import * as Yauzl from "yauzl";

import { compress } from "./Compress.ts";
import { extract } from "./Extract.ts";
import { remove } from "./FileMutations.ts";
import { failureOf, type Member, put, Rng, scratch, tarOf, tree, zipOf } from "./TestTrees.ts";
import { check, restore } from "./VolumeArchiveJobs.ts";
import { Refused, Stopped } from "./WorkerRefusals.ts";

const LONG = 30 * 60_000;

const count = (name: string, fallback: number) =>
  // oxlint-disable-next-line effecttsgo/process-env -- a plain Vitest file: the full run's size comes from its command line
  Number(NodeProcess.env[name] ?? fallback);

const CASES = count("ALLOCO_FUZZ_CASES", 300);
const RACES = count("ALLOCO_RACE_RUNS", 24);

const NAMES = ["a", "b", "a/b", "a/b/c", "./a", "b/", "../x", "/abs", "managed", "a/../b", "é"];
const LINKS = ["a", "b", "..", "/etc", "../../outside", "a/b", "managed"];
const TYPES = ["file", "file", "file", "directory", "symlink", "link", "fifo"] as const;

const membersOf = (rng: Rng): ReadonlyArray<Member> =>
  Array.from({ length: 1 + rng.int(5) }, () => ({
    name: rng.pick(NAMES),
    type: rng.pick(TYPES),
    content: "x".repeat(rng.int(2000)),
    link: rng.pick(LINKS),
    mode: rng.int(0o10000) | 0o600,
  }));

const archiveOf = async (seed: number) => {
  const rng = new Rng(seed);
  // yazl writes no hard link and no name that leaves the archive: those stay to tar.
  const zipped = membersOf(new Rng(seed)).filter(
    ({ name, type }) => type !== "link" && !name.includes("..") && !/^\/|\/$/u.test(name),
  );
  return rng.chance(0.3) && zipped.length > 0 ? zipOf(...zipped) : tarOf(...membersOf(rng));
};

describe("Archives under fuzzing", () => {
  it(
    `land whole or change nothing, and never leave the volume, over ${CASES} seeds`,
    async () => {
      let landed = 0;
      for (let seed = 0; seed < CASES; seed += 1) {
        const work = scratch();
        const volume = NodePath.join(work, "v");
        put(work, "outside/kept", "kept");
        put(volume, "managed", "managed");
        const archive = NodePath.join(work, "archive");
        NodeFS.writeFileSync(archive, await archiveOf(seed));
        NodeFS.copyFileSync(archive, NodePath.join(volume, "archive"));
        const before = tree(volume);
        const exclude = ["managed"];
        const extracted = await failureOf(() =>
          extract({
            volume,
            archive: "archive",
            into: "",
            staging: ".alloco-extract-op",
            room: null,
            shared: false,
            exclude,
            replace: false,
          }),
        );
        if (extracted !== undefined) {
          assert.instanceOf(extracted, Refused, `seed ${seed}`);
          assert.deepStrictEqual(tree(volume), before, `seed ${seed}`);
        } else landed += 1;
        assert.strictEqual(tree(volume)["managed"], "managed", `seed ${seed}`);
        const room = { bytes: 1 << 30, inodes: null, blockBytes: 4096 };
        const upload = { volume, archive, source: "upload", sha256: "", room, exclude } as const;
        const held = tree(volume);
        const refused = await failureOf(() => check(upload));
        const restored = await failureOf(() => restore({ ...upload, shared: null }));
        assert.strictEqual(refused === undefined, restored === undefined, `seed ${seed}`);
        if (restored !== undefined) {
          assert.isTrue(restored instanceof Stopped && !restored.mutated, `seed ${seed}`);
          assert.deepStrictEqual(tree(volume), held, `seed ${seed}`);
        }
        assert.deepStrictEqual(NodeFS.readdirSync(work).toSorted(), ["archive", "outside", "v"]);
        assert.deepStrictEqual(tree(NodePath.join(work, "outside")), { kept: "kept" });
      }
      // Both ends come up: the generator reaches past the checks and through them.
      assert.isAbove(landed, CASES / 10);
      assert.isAbove(CASES - landed, CASES / 10);
    },
    LONG,
  );

  it.each(["compress", "extract", "remove"] as const)(
    `keep everything outside while a folder is swapped for a symlink during %s`,
    async (job) => {
      const secret = "OUTSIDE-SECRET";
      const archive = await tarOf(
        ...Array.from({ length: 50 }, (_, f) => ({ name: `sub/n${f}`, content: "NEW" })),
        { name: "sub/deeper/written", content: "NEW" },
      );
      for (let run = 0; run < RACES / 3; run += 1) {
        const work = scratch();
        const volume = NodePath.join(work, "v");
        const outside = NodePath.join(work, "outside");
        put(outside, "deeper/secret", secret);
        put(outside, "f1", secret);
        for (let f = 0; f < 50; f += 1) put(volume, `world/sub/f${f}`, "inside");
        put(volume, "world/sub/deeper/x", "inside");
        put(volume, "a.tar", archive);
        const before = tree(outside);
        const swapper = NodeChildProcess.spawn(NodeProcess.execPath, [
          "-e",
          `const fs = require("fs"); const [d, o] = process.argv.slice(1);
           process.stdout.write("ready");
           for (;;) {
             try { fs.renameSync(d + "/sub", d + "/sub.real"); } catch {}
             try { fs.symlinkSync(o, d + "/sub"); } catch {}
             try { fs.unlinkSync(d + "/sub"); } catch {}
             try { fs.renameSync(d + "/sub.real", d + "/sub"); } catch {}
           }`,
          NodePath.join(volume, "world"),
          outside,
        ]);
        await new Promise((resolve) => swapper.stdout.once("data", resolve));
        const common = { volume, exclude: [], replace: true };
        // Whether the job wins or loses the race, only what it touches matters.
        await failureOf(() => {
          if (job === "remove") return remove({ volume, exclude: [], path: "world/sub" });
          if (job === "extract") {
            const staging = ".alloco-extract-op";
            const rest = { into: "world", staging, room: null, shared: false };
            return extract({ ...common, archive: "a.tar", ...rest });
          }
          const rest = { archive: "w.tar", format: "tar", maxBytes: null } as const;
          return compress({ ...common, sources: ["world"], ...rest });
        });
        swapper.kill("SIGKILL");
        await new Promise((resolve) => swapper.once("close", resolve));
        assert.deepStrictEqual(tree(outside), before);
        const packed = NodePath.join(volume, "w.tar");
        if (NodeFS.existsSync(packed)) assert.isFalse(NodeFS.readFileSync(packed).includes(secret));
      }
    },
    LONG,
  );

  it(
    "write a zip past the 16-bit and 32-bit limits that reads back whole",
    async () => {
      const root = NodePath.join(scratch(), "v");
      const folders = 66_000;
      for (let index = 0; index < folders; index += 1) {
        NodeFS.mkdirSync(NodePath.join(root, "a", String(index)), { recursive: true });
      }
      const size = 4 * 1024 ** 3 + 5;
      put(root, "a/huge", "");
      NodeFS.truncateSync(NodePath.join(root, "a/huge"), size);
      const job = { volume: root, sources: ["a"], archive: "a.zip", format: "zip" } as const;
      await compress({ ...job, maxBytes: null, exclude: [], replace: false });
      const zip = await Yauzl.openPromise(NodePath.join(root, "a.zip"), { lazyEntries: true });
      let entries = 0;
      let bytes = 0;
      for await (const entry of zip.eachEntry()) {
        entries += 1;
        if (entry.fileName !== "a/huge") continue;
        for await (const chunk of await zip.openReadStreamPromise(entry)) {
          bytes += Buffer.from(chunk).length;
        }
      }
      assert.strictEqual(entries, folders + 2);
      assert.strictEqual(bytes, size);
    },
    LONG,
  );
});
