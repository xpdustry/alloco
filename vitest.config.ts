import * as NodeOS from "node:os";

import { configDefaults, defineConfig } from "vitest/config";
import type { Reporter } from "vitest/reporters";

const isLinux = process.platform === "linux";
const asRoot = isLinux && process.getuid?.() === 0;

/** `pnpm fuzz:archives`' full run of `Fuzz.test.ts`; `pnpm test:deep` runs a few hundred cases. */
const FUZZ_ENV = {
  ALLOCO_FUZZ_CASES: "3500",
  ALLOCO_RACE_RUNS: "520",
  ALLOCO_ROUND_TRIPS: "3000",
  ALLOCO_RESTORE_CASES: "3000",
};

/** Exhaustive crash sweeps, property tests, model checks, and archive fuzzing (`pnpm test:deep`). */
const DEEP_PATTERNS = [
  "**/*.crash.test.ts",
  "**/*.crash.*.test.ts",
  "**/*.property.test.ts",
  "**/*.property.*.test.ts",
  "**/*.model.test.ts",
  "**/Fuzz.test.ts",
];

const DEEP_INCLUDE = DEEP_PATTERNS.map((pattern) => `packages/*/src/${pattern}`);

/**
 * The rows tagged `root`, by file. `pnpm test:root` passes only when exactly these ran: a root
 * row that skips, loses its tag or goes away fails it until this list changes on purpose.
 */
const ROOT_ROWS: Readonly<Record<string, number>> = {
  "packages/server/src/console/Console.test.ts": 1,
  "packages/server/src/host/Host.test.ts": 2,
  "packages/server/src/host/HostRules.test.ts": 1,
  "packages/server/src/lifecycle/BackupRoundTrip.test.ts": 2,
  "packages/server/src/system/StoreRules.test.ts": 1,
  "packages/server/src/worker/contained/Privileged.test.ts": 3,
  "packages/server/src/worker/contained/SharedRestore.test.ts": 2,
  "packages/server/src/worker/contained/Snapshot.test.ts": 1,
  "packages/server/src/worker/contained/TreeRules.test.ts": 1,
};

/**
 * Counts the rows tagged `root` and `unprivileged` and says how many ran; under `pnpm test:root`,
 * fails unless exactly `ROOT_ROWS` ran.
 */
const privilegedRows = (rootRun: boolean): Reporter => ({
  onTestRunEnd(modules) {
    if (!isLinux) {
      process.stdout.write(`\n Server tests skipped on ${process.platform} (Linux only)\n`);
      return;
    }
    const rows = modules.flatMap((module) => [...module.children.allTests()]);
    const tally = (tag: string) => {
      const tagged = rows.filter((row) => row.tags.includes(tag));
      const ran = tagged.filter((row) => row.result().state !== "skipped");
      return { tagged, ran, line: `${ran.length}/${tagged.length} ${tag}` };
    };
    const root = tally("root");
    const unprivileged = tally("unprivileged");
    process.stdout.write(`\n Privileged rows: ${root.line}, ${unprivileged.line} ran\n`);
    const stray = root.tagged.filter((row) => row.module.project.name !== "node");
    if (stray.length > 0) {
      const listed = stray
        .map((row) => `   ${row.module.relativeModuleId} (${row.module.project.name})\n`)
        .join("");
      process.stderr.write(` root-tagged tests must live in the node project\n${listed}`);
      process.exitCode = 1;
    }
    if (!rootRun) return;
    const ran = new Map<string, number>();
    for (const row of root.ran) {
      const file = row.module.relativeModuleId;
      ran.set(file, (ran.get(file) ?? 0) + 1);
    }
    const files = new Set([...Object.keys(ROOT_ROWS), ...ran.keys()]);
    const off = [...files]
      .filter((file) => (ROOT_ROWS[file] ?? 0) !== (ran.get(file) ?? 0))
      .map((file) => `   ${file}: ${ran.get(file) ?? 0} ran, ${ROOT_ROWS[file] ?? 0} expected\n`);
    if (off.length > 0) {
      process.stderr.write(` test:root: root rows differ from ROOT_ROWS\n${off.join("")}`);
      process.exitCode = 1;
    }
  },
});

export default defineConfig(({ mode }) => {
  // `pnpm test:root` runs the root-only rows: refuse to start where they would all skip.
  const rootRun = mode === "root";
  if (rootRun && !asRoot) {
    throw new Error(
      "test:root --host requires root: run `pnpm test:root` (uses a root container) or run with sudo",
    );
  }
  return {
    test: {
      // Files share workers: IDs keep monotonic state per Clock instance, and tests use their own
      // temp dirs.
      isolate: false,
      maxWorkers: Math.min(12, NodeOS.availableParallelism()),
      testTimeout: 30_000,
      reporters: ["default", privilegedRows(rootRun)],
      env: mode === "fuzz" ? FUZZ_ENV : {},
      // `ALLOCO_TEST_IDS=short pnpm test` mints short IDs in scrambled order, as a counter will.
      setupFiles:
        process.env["ALLOCO_TEST_IDS"] === "short" ? ["packages/contract/src/TestIdsSetup.ts"] : [],
      // A tag not defined below fails the run, so these two decide which rows need root and which
      // need a refusal root would override.
      strictTags: true,
      tags: [
        {
          name: "root",
          description:
            "Needs root: real mounts and quotas, other users' files. Run by `pnpm test:root`.",
          skip: !asRoot,
        },
        {
          name: "unprivileged",
          description:
            "Needs a permission refusal that root's capabilities override. Run by `pnpm test`.",
          skip: asRoot,
        },
      ],
      projects: [
        {
          extends: true,
          test: {
            name: "node",
            include: [
              "oxlint/**/*.test.ts",
              "packages/contract/src/**/*.test.ts",
              "packages/panel/src/**/*.test.ts",
              // Server tests exercise Linux host, container, and filesystem primitives.
              ...(isLinux ? ["packages/server/src/**/*.test.ts"] : []),
            ],
            // Docker and recipe rows need a real engine and root, under `pnpm test:docker` and
            // `pnpm test:recipes`; dom and deep rows have projects of their own.
            exclude: [
              ...configDefaults.exclude,
              "**/*.docker.test.ts",
              "**/*.recipes.test.ts",
              "**/*.dom.test.{ts,tsx}",
              ...DEEP_PATTERNS,
            ],
          },
        },
        {
          extends: true,
          test: {
            name: "dom",
            // The panel's hooks, mounted in an emulated DOM with the one `fetch` each test stubs.
            include: ["packages/panel/src/**/*.dom.test.{ts,tsx}"],
            setupFiles: ["packages/panel/src/domTestSetup.ts"],
            environment: "happy-dom",
            isolate: true,
          },
        },
        {
          extends: true,
          test: {
            name: "deep",
            include: isLinux ? DEEP_INCLUDE : [],
            exclude: [...configDefaults.exclude, "**/*.docker.test.ts"],
          },
        },
      ],
    },
  };
});
