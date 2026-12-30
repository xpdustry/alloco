import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";

import { labShards } from "./plan-ci.mjs";

const LABS_DIR = "packages/labs/src/containerd";
export const LAB_SUFFIX = ".containerd.test.ts";

// Approximate seconds per file, so no runner waits long for another.
export const WEIGHTS = {
  Snapshots: 75,
  Runs: 70,
  UpdaterKills: 70,
  UpdaterRestarts: 65,
  ProjectNetwork: 55,
  BackupS3: 50,
  BuildDisks: 50,
  InstallDrill: 50,
  Hardening: 40,
  Builds: 40,
  Updater: 40,
  Volumes: 40,
  VolumeTransfer: 35,
  Engine: 35,
  Gateway: 35,
  Secrets: 35,
  StorageFailures: 35,
  Rollback: 60,
  Quota: 30,
  Conformance: 25,
  QuietVolumes: 25,
  WorkerRecovery: 20,
  GatewayFence: 10,
};
const nameOf = (file) => NodePath.basename(file, LAB_SUFFIX);
const weightOf = (file) => WEIGHTS[nameOf(file)] ?? 40;

const LAB_WORKERS = 4;
const SERIAL_SHARDS = 3;

export const SHARED_LABS = new Set([
  "BackupS3",
  "BuildDisks",
  "Builds",
  "Conformance",
  "Gateway",
  "GatewayFence",
  "Hardening",
  "ProjectNetwork",
  "QuietVolumes",
  "Quota",
  "Rollback",
  "Runs",
  "Snapshots",
  "StorageFailures",
  "VolumeTransfer",
  "Volumes",
  "WorkerRecovery",
]);
export const canShareEngine = (file) => SHARED_LABS.has(nameOf(file));

// Longest first, each onto the lightest shard so far.
function pack(files, shards) {
  const bins = shards.map(() => ({ files: [], weight: 0 }));
  const longestFirst = files.toSorted((a, b) => weightOf(b) - weightOf(a) || a.localeCompare(b));
  for (const file of longestFirst) {
    const lightest = bins.reduce((best, bin) => (bin.weight < best.weight ? bin : best));
    lightest.files.push(file);
    lightest.weight += weightOf(file);
  }
  return bins.map((bin) => bin.files);
}

const trackedLabs = () =>
  NodeChildProcess.execFileSync("git", ["ls-files", "-z", LABS_DIR], { encoding: "utf8" })
    .split("\0")
    .filter((file) => file.endsWith(LAB_SUFFIX));

// Every tracked file lands in exactly one shard, a new one included.
export function packLabs() {
  const { shared = [], serial = [] } = Object.groupBy(trackedLabs(), (file) =>
    canShareEngine(file) ? "shared" : "serial",
  );
  return [
    ...pack(shared, labShards.slice(SERIAL_SHARDS)),
    ...pack(serial, labShards.slice(0, SERIAL_SHARDS)),
  ];
}

export function labRuns(files) {
  const { shared = [], serial = [] } = Object.groupBy(files, (file) =>
    canShareEngine(file) ? "shared" : "serial",
  );
  return [
    ["--fileParallelism", `--maxWorkers=${LAB_WORKERS}`, ...shared],
    ["--no-file-parallelism", ...serial],
  ].filter((args) => args.some((arg) => !arg.startsWith("--")));
}

const SUITES = {
  unit: { shards: [], packed: () => [] },
  labs: { script: "test:containerd", shards: labShards, packed: packLabs, runs: labRuns },
};

function filtersFor(suite, shard) {
  const filters =
    shard === undefined || shard === "selected"
      ? JSON.parse(NodeProcess.env.FILTERS ?? "[]")
      : suite.packed()[suite.shards.indexOf(shard)];
  if (
    !Array.isArray(filters) ||
    !filters.length ||
    filters.some((file) => typeof file !== "string" || !/^[\w][\w./-]*$/u.test(file))
  ) {
    throw new Error("Missing or invalid test filters");
  }
  return filters;
}

if (import.meta.main) {
  const [name, shard] = NodeProcess.argv.slice(2);
  const suite = Object.hasOwn(SUITES, name ?? "") ? SUITES[name] : undefined;
  if (suite === undefined || (name === "unit" && shard)) throw new Error("Invalid test suite");
  const filters = filtersFor(suite, shard);
  if (suite.script === undefined) {
    // Include the deep project so a single crash, property or schedule test actually runs.
    NodeChildProcess.execFileSync("bun", ["--bun", "vitest", "run", ...filters], {
      stdio: "inherit",
    });
  } else {
    // Labs own the whole host. Never run them on a contributor's workstation or a persistent runner.
    if (NodeProcess.env.RUNNER_ENVIRONMENT !== "github-hosted")
      throw new Error("Expected a hosted runner");
    for (const args of suite.runs(filters)) {
      NodeChildProcess.execFileSync(
        "sudo",
        ["env", "PATH=" + NodeProcess.env.PATH, "bun", "run", suite.script, ...args],
        { stdio: "inherit" },
      );
    }
  }
}
