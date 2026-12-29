import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";

import { configDefaults, defineConfig } from "vitest/config";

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

/** A directory in memory for the many SQLite stores, where /dev/shm has room and runs programs. */
const testTmpdir = (): { readonly TMPDIR?: string } => {
  if (!isLinux || asRoot || process.env.TMPDIR !== undefined) return {};
  try {
    const shm = NodeFS.statfsSync("/dev/shm");
    if (shm.bavail * shm.bsize < 512 * 1024 * 1024) return {};
    const dir = NodeFS.mkdtempSync("/dev/shm/alloco-");
    process.once("exit", () => NodeFS.rmSync(dir, { recursive: true, force: true }));
    // Tests run stand-ins for host commands from TMPDIR. On a noexec mount the shell could
    // silently fall through to the real command.
    const probe = dir + "/probe";
    NodeFS.writeFileSync(probe, "", { mode: 0o700 });
    NodeFS.accessSync(probe, NodeFS.constants.X_OK);
    return { TMPDIR: dir };
  } catch {
    return {};
  }
};

export default defineConfig(({ mode }) => {
  const rootRun = mode === "root";
  if (rootRun && !asRoot) {
    throw new Error(
      "test:root needs root and changes the host's firewall. Run it with sudo on a disposable VM.",
    );
  }
  return {
    plugins: [shellText],
    test: {
      isolate: false,
      // BootProcess starts nodes that repair the same host firewall LinuxNetwork changes.
      fileParallelism: !rootRun,
      maxWorkers: Math.min(12, NodeOS.availableParallelism()),
      testTimeout: 30_000,
      env: mode === "fuzz" ? FUZZ_ENV : {},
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
            env: { ALLOCO_TEST_HOST_TMPDIR: NodeOS.tmpdir(), ...testTmpdir() },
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
            include: isLinux ? DEEP_PATTERNS.map((pattern) => `packages/*/src/${pattern}`) : [],
          },
        },
      ],
    },
  };
});
