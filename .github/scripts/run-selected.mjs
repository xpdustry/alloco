import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";

import { labShards, recipeShards } from "./plan-ci.mjs";

const LABS_DIR = "packages/labs/src/containerd";
export const LAB_SUFFIX = ".containerd.test.ts";
export const RECIPE_SUFFIX = ".recipes.test.ts";

// Approximate seconds per file, so no runner waits long for another.
const WEIGHTS = {
  InstallDrill: 120,
  Updater: 115,
  BuildDisks: 100,
  Gateway: 90,
  Workloads: 75,
  Snapshots: 65,
  ProjectNetwork: 50,
  Conformance: 40,
  Wake: 40,
  BackupS3: 35,
  Builds: 35,
  Engine: 30,
  StorageFailures: 30,
  Hardening: 25,
  Runs: 20,
  GatewayFence: 15,
  Quota: 15,
  Volumes: 15,
  Network: 15,
  ManagedFiles: 10,
  Memory: 10,
  QuietVolumes: 10,
  VolumeTransfer: 10,
  WorkerRecovery: 10,
  NodeContainer: 10,
  Exec: 5,
  RestoreTree: 5,
  Palworld: 300,
  Satisfactory: 170,
  ShippedRecipes: 75,
  Catalogue: 70,
};
const nameOf = (file) => {
  const suffix = [LAB_SUFFIX, RECIPE_SUFFIX].find((ending) => file.endsWith(ending)) ?? "";
  return NodePath.basename(file, suffix);
};
const weightOf = (file) => WEIGHTS[nameOf(file)] ?? 25;

const LAB_WORKERS = 4;
const SERIAL_SHARDS = 2;

const SHARED_LABS = new Set([
  "BackupS3",
  "BuildDisks",
  "Builds",
  "Conformance",
  "Exec",
  "Gateway",
  "GatewayFence",
  "Hardening",
  "ManagedFiles",
  "Memory",
  "Network",
  "NodeContainer",
  "ProjectNetwork",
  "QuietVolumes",
  "Quota",
  "RestoreTree",
  "Runs",
  "Snapshots",
  "StorageFailures",
  "VolumeTransfer",
  "Volumes",
  "WorkerRecovery",
  "Workloads",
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

const tracked = (suffix) =>
  NodeChildProcess.execFileSync("git", ["ls-files", "-z", LABS_DIR], { encoding: "utf8" })
    .split("\0")
    .filter((file) => file.endsWith(suffix));

// Every tracked file lands in exactly one shard, a new one included.
export function packLabs() {
  const { shared = [], serial = [] } = Object.groupBy(tracked(LAB_SUFFIX), (file) =>
    canShareEngine(file) ? "shared" : "serial",
  );
  return [
    ...pack(shared, labShards.slice(SERIAL_SHARDS)),
    ...pack(serial, labShards.slice(0, SERIAL_SHARDS)),
  ];
}
export const packRecipes = () => pack(tracked(RECIPE_SUFFIX), recipeShards);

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
  recipes: {
    script: "test:recipes",
    shards: recipeShards,
    packed: packRecipes,
    runs: (files) => [files],
  },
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
