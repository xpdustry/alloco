import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";

import { configDefaults, defineConfig } from "vitest/config";
import type { Reporter } from "vitest/reporters";

import { shellText } from "./scripts/VitestShell.ts";

const isLinux = process.platform === "linux";
const asRoot = isLinux && process.getuid?.() === 0;

const FUZZ_ENV = {
  ALLOCO_FUZZ_CASES: "3500",
  ALLOCO_RACE_RUNS: "520",
  ALLOCO_ROUND_TRIPS: "3000",
  ALLOCO_RESTORE_CASES: "3000",
};

const DEEP_PATTERNS = [
  "**/*.crash.test.ts",
  "**/*.crash.*.test.ts",
  "**/*.property.test.ts",
  "**/*.property.*.test.ts",
  "**/*.schedule.test.ts",
  "**/Fuzz.test.ts",
];

const MEMORY_TMP_ROOM = 512 * 1024 * 1024;

const testTmpdir = (): string | undefined => {
  if (!isLinux || asRoot || process.env.TMPDIR !== undefined) return undefined;
  try {
    const shm = NodeFS.statfsSync("/dev/shm");
    if (shm.bavail * shm.bsize < MEMORY_TMP_ROOM) return undefined;
    const dir = NodeFS.mkdtempSync("/dev/shm/alloco-");
    process.once("exit", () => {
      try {
        NodeFS.rmSync(dir, { recursive: true, force: true });
      } catch {}
    });
    // Several tests execute stand-ins for host commands from TMPDIR. On a
    // noexec mount the shell could silently fall through to the real command.
    const probe = dir + "/probe";
    NodeFS.writeFileSync(probe, "", { mode: 0o700 });
    NodeFS.accessSync(probe, NodeFS.constants.X_OK);
    NodeFS.unlinkSync(probe);
    return dir;
  } catch {
    return undefined;
  }
};

const DEEP_INCLUDE = DEEP_PATTERNS.map((pattern) => `packages/*/src/${pattern}`);

const ROOT_ROWS: Readonly<Record<string, number>> = {
  "packages/labs/src/node/BootProcess.test.ts": 4,
  "packages/labs/src/node/BrokenDisk.test.ts": 1,
  "packages/runtime/src/console/Console.test.ts": 1,
  "packages/runtime/src/host/Host.test.ts": 2,
  "packages/runtime/src/host/HostRules.test.ts": 1,
  "packages/runtime/src/net/LinuxNetwork.test.ts": 8,
  "packages/server/src/backups/BackupRoundTrip.test.ts": 2,
  "packages/server/src/system/StoreRules.test.ts": 1,
  "packages/worker/src/Privileged.test.ts": 4,
  "packages/worker/src/SharedRestore.test.ts": 2,
  "packages/worker/src/Snapshot.test.ts": 1,
  "packages/worker/src/TreeRules.test.ts": 1,
};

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
  const rootRun = mode === "root";
  if (rootRun && !asRoot) {
    throw new Error(
      "test:root needs root and changes the host's firewall. Run it with sudo on a disposable VM.",
    );
  }
  const tmpdir = testTmpdir();
  return {
    plugins: [shellText],
    test: {
      isolate: false,
      // BootProcess starts nodes that repair the same host firewall LinuxNetwork changes.
      fileParallelism: !rootRun,
      maxWorkers: Math.min(12, NodeOS.availableParallelism()),
      testTimeout: 30_000,
      reporters: ["default", privilegedRows(rootRun)],
      env: mode === "fuzz" ? FUZZ_ENV : {},
      setupFiles: [
        "packages/contract/src/TestIdsSetup.ts",
        "packages/core/src/observability/TestTraceShapeSetup.ts",
      ],
      strictTags: true,
      tags: [
        {
          name: "root",
          description:
            "Requires root for mounts, quotas, networks and other users' files. Run `bun run test:root` as root on a disposable VM.",
          skip: !asRoot,
        },
        {
          name: "unprivileged",
          description:
            "Needs a permission refusal that root's capabilities override. Run `bun run test`.",
          skip: asRoot,
        },
      ],
      projects: [
        {
          extends: true,
          test: {
            name: "node",
            env: {
              ALLOCO_TEST_HOST_TMPDIR: NodeOS.tmpdir(),
              ...(tmpdir === undefined ? {} : { TMPDIR: tmpdir }),
            },
            include: [
              "oxlint/**/*.test.ts",
              "scripts/*.test.ts",
              ...(isLinux
                ? ["packages/*/src/**/*.test.ts"]
                : ["packages/contract/src/**/*.test.ts", "packages/panel/src/**/*.test.ts"]),
            ],
            exclude: [
              ...configDefaults.exclude,
              "**/*.containerd.test.ts",
              "**/*.recipes.test.ts",
              ...DEEP_PATTERNS,
            ],
          },
        },
        {
          extends: true,
          test: {
            name: "deep",
            include: isLinux ? DEEP_INCLUDE : [],
          },
        },
      ],
    },
  };
});
