/**
 * The storage-paths audit's fuzzer, directory-swap race, round trip and uploaded restores,
 * bounded: a few hundred seeded cases here, the full run with `pnpm fuzz:archives` (its sizes in
 * `vitest.config.ts`).
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";

import { assert, describe, it } from "@effect/vitest";
import * as Yauzl from "yauzl";

import { compress } from "./Compress.ts";
import { caseOf, Rng, runCase, runRace, runRestoreCase, runRoundTrip } from "./TestFuzz.ts";
import { scratch, tarOf, TEST_KEY } from "./TestTrees.ts";

const count = (name: string, fallback: number) => {
  // oxlint-disable-next-line effecttsgo/process-env -- a plain Vitest file: the full run's size comes from its command line
  const set = Number(NodeProcess.env[name] ?? "");
  return Number.isSafeInteger(set) && set > 0 ? set : fallback;
};

const CASES = count("ALLOCO_FUZZ_CASES", 300);
const RACES = count("ALLOCO_RACE_RUNS", 24);
const ROUND_TRIPS = count("ALLOCO_ROUND_TRIPS", 150);
const RESTORES = count("ALLOCO_RESTORE_CASES", 200);
const SEED = count("ALLOCO_FUZZ_SEED", 404);
/** The slowest a case may be: the deepest path any archive may hold is a few hundred directories. */
const CASE_MS = 5000;
const LONG = 30 * 60_000;

describe("Extract under fuzzing", () => {
  it(
    `keeps every invariant over ${CASES} seeded archives, hostile and valid`,
    async () => {
      const work = NodePath.join(scratch(), "case");
      const statuses: Record<string, number> = {};
      const failures: Array<string> = [];
      for (let i = 0; i < CASES; i += 1) {
        const seed = SEED * 1_000_003 + i;
        const made = caseOf(seed, i % 2 === 0 ? 0.8 : 0);
        const flags = new Rng(seed ^ 0x5eed);
        const outcome = await runCase(work, made.data, flags.chance(0.5), flags.chance(0.2));
        const key = `${made.zip ? "zip" : "tar"}:${outcome.status}`;
        statuses[key] = (statuses[key] ?? 0) + 1;
        const problems = [
          ...outcome.problems,
          ...(outcome.ms > CASE_MS ? [`took ${Math.round(outcome.ms)} ms`] : []),
        ];
        if (problems.length > 0) {
          failures.push(`seed ${seed} (${made.notes.join(",")}): ${problems.join(" | ")}`);
        }
      }
      assert.deepStrictEqual(failures, []);
      // Both verdicts come up: the generator still reaches past the checks and through them.
      assert.isAbove((statuses["tar:ok"] ?? 0) + (statuses["zip:ok"] ?? 0), CASES / 10);
      assert.isAbove((statuses["tar:refused"] ?? 0) + (statuses["zip:refused"] ?? 0), CASES / 10);
    },
    LONG,
  );

  it(
    `restores every upload whole or changes nothing, over ${RESTORES} seeded archives`,
    async () => {
      const work = NodePath.join(scratch(), "restore");
      const statuses: Record<string, number> = {};
      const failures: Array<string> = [];
      for (let i = 0; i < RESTORES; i += 1) {
        const seed = SEED * 1_000_003 + i;
        const made = caseOf(seed, i % 2 === 0 ? 0.8 : 0);
        const outcome = await runRestoreCase(work, seed, made.data);
        statuses[outcome.status] = (statuses[outcome.status] ?? 0) + 1;
        const problems = [
          ...outcome.problems,
          ...(outcome.ms > CASE_MS ? [`took ${Math.round(outcome.ms)} ms`] : []),
        ];
        if (problems.length > 0) {
          failures.push(`seed ${seed} (${made.notes.join(",")}): ${problems.join(" | ")}`);
        }
      }
      assert.deepStrictEqual(failures, []);
      assert.isAbove(statuses["ok"] ?? 0, RESTORES / 10);
      assert.isAbove(statuses["refused"] ?? 0, RESTORES / 10);
    },
    LONG,
  );

  it(
    `keeps everything outside while a directory is swapped for a symlink, ${RACES} runs`,
    async () => {
      const work = NodePath.join(scratch(), "race");
      const entries = [
        ...Array.from({ length: 50 }, (_, f) => ({ name: `sub/n${f}`, content: "NEW" })),
        { name: "sub/deeper/written", content: "NEW" },
      ];
      const archive = await tarOf(...entries);
      const failures: Array<string> = [];
      for (let i = 0; i < RACES; i += 1) {
        const mode = i % 2 === 0 ? "compress" : "extract";
        const { status, problems } = await runRace(work, mode, archive);
        if (problems.length > 0) failures.push(`${mode} ${i} (${status}): ${problems.join(" | ")}`);
      }
      assert.deepStrictEqual(failures, []);
    },
    LONG,
  );

  it(
    `lands every tree it packs exactly as it was, or refuses naming the entry, ${ROUND_TRIPS} trees`,
    async () => {
      const work = NodePath.join(scratch(), "round");
      const statuses: Record<string, number> = {};
      const failures: Array<string> = [];
      for (let i = 0; i < ROUND_TRIPS; i += 1) {
        const seed = SEED * 1_000_003 + i;
        const { status, format, problems } = await runRoundTrip(work, seed);
        statuses[status] = (statuses[status] ?? 0) + 1;
        if (problems.length > 0) failures.push(`seed ${seed} ${format}: ${problems.join(" | ")}`);
      }
      assert.deepStrictEqual(failures, []);
      // Both verdicts come up: most trees travel, and the names that cannot are reached.
      assert.isAbove(statuses["ok"] ?? 0, ROUND_TRIPS / 4);
      assert.isAbove(statuses["refused"] ?? 0, ROUND_TRIPS / 10);
    },
    LONG,
  );
});

describe("Compress at scale", () => {
  it(
    "writes a zip past the 32-bit limits that reads back whole",
    async () => {
      const root = NodePath.join(scratch(), "v");
      // More entries than 16 bits count, and a sparse file longer than 32 bits hold.
      const folders = 66_000;
      for (let index = 0; index < folders; index += 1) {
        NodeFS.mkdirSync(NodePath.join(root, "a", String(index)), { recursive: true });
      }
      const size = 4 * 1024 ** 3 + 5;
      NodeFS.writeFileSync(NodePath.join(root, "a", "huge"), "");
      NodeFS.truncateSync(NodePath.join(root, "a", "huge"), size);
      await compress(
        {
          exclude: [],
          replace: false,
          volume: root,
          sources: ["a"],
          archive: "a.zip",
          format: "zip",
          maxBytes: null,
        },
        TEST_KEY,
      );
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
