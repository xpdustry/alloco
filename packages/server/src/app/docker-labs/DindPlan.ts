/** Pure CLI parsing, container scheduling, and output/telemetry parsing for `Dind.ts`. */
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

const SUITES = ["root", "docker", "recipes"] as const;
export type Suite = (typeof SUITES)[number];

const isSuite = (value: string | undefined): value is Suite =>
  value === "root" || value === "docker" || value === "recipes";

export const usage = (suite: Suite) =>
  suite === "root"
    ? `pnpm test:root [--host] [--clean] [--no-cache]

  runs the root-only unit tests (tagged \`root\`) in a privileged root container with xfsprogs
  --host        run directly on this host (requires root + xfsprogs, e.g. CI or a root VM)
  --clean       remove the cached container volumes first
  --no-cache    use a throwaway pnpm volume for this run, leaving the cache as it is`
    : suite === "recipes"
      ? `pnpm test:recipes [--host] [--clean] [--no-cache] [-- FILTER...]

  runs the shipped recipes against their real upstreams in a DinD container
  --host        run directly on this host (requires root + Docker 29)
  --clean       remove the cached container volumes first
  --no-cache    use throwaway volumes for this run, leaving the cache as it is`
      : `pnpm test:docker [--host] [--jobs N] [--clean] [--no-cache] [-- FILTER...]

  runs the real-Docker labs in parallel DinD containers (FILTERs pick lab files)
  --host        run directly on this host (requires root + Docker 29)
  -j, --jobs N  lab files run at once in the engine they share, with exclusive files split across
                two engines of their own (default: one per CPU, at most 6; 1 runs all serially in
                one engine)
  --clean       remove the cached container volumes first
  --no-cache    use throwaway volumes for this run, leaving the cache as it is`;

export interface Options {
  readonly suite: Suite;
  readonly filters: ReadonlyArray<string>;
  readonly jobs: number | undefined;
  readonly host: boolean;
  readonly clean: boolean;
  readonly throwaway: boolean;
  readonly help: boolean;
}

const FLAGS = ["--host", "--clean", "--no-cache", "-h", "--help"];
const JOBS = ["-j", "--jobs"];

interface Split {
  readonly flags: ReadonlyArray<string>;
  readonly filters: ReadonlyArray<string>;
  readonly jobs: ReadonlyArray<string>;
}

const split = (args: ReadonlyArray<string>): Split | string => {
  const flags: Array<string> = [];
  const filters: Array<string> = [];
  const jobs: Array<string> = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--") {
      filters.push(...args.slice(i + 1));
      break;
    }
    if (arg.startsWith("--jobs=")) {
      jobs.push(arg.slice("--jobs=".length));
    } else if (JOBS.includes(arg)) {
      const value = args[i + 1];
      if (value === undefined) return `${arg} needs a number`;
      jobs.push(value);
      i += 1;
    } else if (arg.startsWith("-")) {
      flags.push(arg);
    } else {
      filters.push(arg);
    }
  }
  return { flags, filters, jobs };
};

const jobsOf = (given: ReadonlyArray<string>): number | undefined | string => {
  const last = given.at(-1);
  if (last === undefined) return undefined;
  const jobs = Number(last);
  return Number.isInteger(jobs) && jobs >= 1
    ? jobs
    : `--jobs takes a whole number from 1, not ${last}`;
};

export const parse = (args: ReadonlyArray<string>): Options | string => {
  const [suite, ...rest] = args;
  if (!isSuite(suite)) return `expected suite (${Arr.join(SUITES, " | ")})`;
  const parts = split(rest);
  if (typeof parts === "string") return parts;
  const { flags, filters } = parts;
  const unknown = Arr.findFirst(flags, (flag) => !FLAGS.includes(flag));
  if (Option.isSome(unknown)) return `unknown flag ${unknown.value}`;
  const jobs = jobsOf(parts.jobs);
  if (typeof jobs === "string") return jobs;
  const host = flags.includes("--host");
  const clean = flags.includes("--clean");
  const throwaway = flags.includes("--no-cache");
  const help = flags.some((flag) => flag === "-h" || flag === "--help");
  if (!help) {
    if (suite === "root" && filters.length > 0) {
      return "test:root always runs every root-tagged test and does not take filters";
    }
    if (suite !== "docker" && jobs !== undefined) {
      return `--jobs only applies to test:docker`;
    }
    if (host && (jobs !== undefined || clean || throwaway)) {
      return "--host runs directly on this host and cannot be combined with --jobs, --clean or --no-cache";
    }
  }
  return { suite, filters, jobs, host, clean, throwaway, help };
};

export const vitestArgs = (suite: Suite, filters: ReadonlyArray<string>): ReadonlyArray<string> => {
  switch (suite) {
    case "root":
      return [
        "vitest",
        "run",
        "--mode",
        "root",
        "--project=node",
        "--tagsFilter",
        "root",
        // Keep root runs from writing root-owned cache or `.vite-temp` files into `node_modules/`.
        "--configLoader",
        "native",
        "--no-cache",
        "--no-fsModuleCache",
      ];
    case "docker":
      return ["vitest", "run", "--config", "vitest.docker.config.ts", ...filters];
    case "recipes":
      return ["vitest", "run", "--config", "vitest.recipes.config.ts", ...filters];
  }
};

export const LABS_DIR = "packages/server/src/app/docker-labs";
export const LAB_SUFFIX = ".docker.test.ts";

/** Approximate durations (seconds) used to balance lab files across runners and engines. */
const WEIGHTS: Readonly<Record<string, number>> = {
  InstallDrill: 119,
  Updater: 101,
  BuildDisks: 99,
  Gateway: 90,
  Runs: 65,
  BackupS3: 50,
  Snapshots: 50,
  Quota: 45,
  Builds: 43,
  Network: 32,
  StorageFailures: 28,
  ManagedFiles: 26,
  Wake: 22,
  VolumeTransfer: 20,
  Conformance: 18,
  QuietVolumes: 16,
  WorkerRecovery: 14,
  Memory: 12,
  RestoreTree: 12,
  GatewayFence: 12,
  Hardening: 11,
  Volumes: 11,
  NodeContainer: 7,
  Exec: 3,
};
const UNLISTED_WEIGHT = 12;

const nameOf = (file: string) => Str.split(file, "/").at(-1)?.replace(LAB_SUFFIX, "") ?? "";

export const weightOf = (file: string) => WEIGHTS[nameOf(file)] ?? UNLISTED_WEIGHT;

// Matches Vitest's case-insensitive substring file filtering.
const matchesFilter = (file: string, filter: string) =>
  file.toLowerCase().includes(filter.replace(/^\.\//u, "").toLowerCase());

const picked = (files: ReadonlyArray<string>, filters: ReadonlyArray<string>) =>
  filters.length === 0
    ? files
    : Arr.filter(files, (file) => Arr.some(filters, (filter) => matchesFilter(file, filter)));

const isPassthroughFilter = (filter: string) => filter.startsWith("-") || filter.includes(":");

/** Longest-processing-time (LPT) bin packing across at most `shards` bins, dropping empty bins. */
export const pack = (
  files: ReadonlyArray<string>,
  shards: number,
  weigh: (file: string) => number = weightOf,
) => {
  const bins = Arr.makeBy(Math.max(1, Math.min(shards, files.length)), () => ({
    files: new Array<string>(),
    weight: 0,
  }));
  const longestFirst = [...files].sort((a, b) => weigh(b) - weigh(a) || a.localeCompare(b));
  for (const file of longestFirst) {
    const lightest = bins.reduce((best, bin) => (bin.weight < best.weight ? bin : best));
    lightest.files.push(file);
    lightest.weight += weigh(file);
  }
  return Arr.filter(bins, (bin) => bin.files.length > 0);
};

/**
 * Lab files safe to run concurrently in one Docker daemon: none needs host ports 80/443 or
 * restarts dockerd, their fixed ports are disjoint (Updater 4186/4187, Network 18080,
 * BackupS3 3900, BuildDisks 8443), and each Vitest worker gets its own subnet pool (`Lab.live`).
 * Unlisted files default to an exclusive engine.
 */
const SHARED = new Set([
  "BackupS3",
  "BuildDisks",
  "Builds",
  "Conformance",
  "ManagedFiles",
  "Memory",
  "Network",
  "NodeContainer",
  "QuietVolumes",
  "Quota",
  "RestoreTree",
  "Runs",
  "Snapshots",
  "StorageFailures",
  "Updater",
  "Volumes",
  "VolumeTransfer",
  "WorkerRecovery",
]);

export const canShareEngine = (file: string) => SHARED.has(nameOf(file));

/**
 * Lab files that need a gateway serving on 80 and 443 of its engine's host network. Other labs may
 * start one too, but pass without those ports. CI runs these in DinD: some hosted runners already listen on 127.0.0.2:443, which refuses Caddy's `:443`
 * (https://github.com/actions/runner-images/issues/15496).
 */
const GATEWAYS = new Set(["Gateway", "GatewayFence", "Hardening", "InstallDrill"]);

export const requiresGateway = (file: string) => GATEWAYS.has(nameOf(file));

const EXCLUSIVE_ENGINES = 2;

export interface Job {
  /** Container/engine suffix: `root`, `recipes`, `pool`, or `x1`…. */
  readonly id: string;
  readonly suite: Suite;
  /** Vitest options and filters passed after `--`. */
  readonly filters: ReadonlyArray<string>;
  readonly files: number;
  readonly weight: number;
}

export const defaultJobs = (parallelism: number) => Math.min(6, Math.max(1, parallelism));

const weighed = (files: ReadonlyArray<string>) =>
  Arr.reduce(files, 0, (sum, file) => sum + weightOf(file));

/**
 * Plans container jobs for `options`: `root` and `recipes` run in one container; `docker` runs
 * `SHARED` files concurrently in `pool` and LPT-packs exclusive files across `x1`/`x2` unless
 * `--jobs 1`, a single file, or passthrough/unmatched filters keep everything in `pool`.
 */
export const plan = (
  options: Options,
  labFiles: ReadonlyArray<string>,
  parallelism: number,
): ReadonlyArray<Job> => {
  if (options.suite !== "docker") {
    return [
      {
        id: options.suite,
        suite: options.suite,
        filters: options.suite === "recipes" ? options.filters : [],
        files: 0,
        weight: 0,
      },
    ];
  }
  const files = picked(labFiles, options.filters);
  const allMatched = Arr.every(options.filters, (filter) =>
    Arr.some(labFiles, (file) => matchesFilter(file, filter)),
  );
  const splittable =
    files.length > 0 && allMatched && !Arr.some(options.filters, isPassthroughFilter);
  const jobs = options.jobs ?? defaultJobs(parallelism);
  if (jobs === 1 || !splittable || files.length <= 1) {
    return [
      {
        id: "pool",
        suite: "docker",
        filters: options.filters,
        files: files.length,
        weight: weighed(files),
      },
    ];
  }
  const shared = Arr.filter(files, canShareEngine);
  const exclusive = Arr.filter(files, (file) => !canShareEngine(file));
  const workers = Math.min(jobs, shared.length);
  return [
    ...(shared.length === 0
      ? []
      : [
          {
            id: "pool",
            suite: "docker",
            filters: [
              ...(workers > 1 ? ["--fileParallelism", `--maxWorkers=${workers}`] : []),
              ...shared,
            ],
            files: shared.length,
            weight: weighed(shared),
          } satisfies Job,
        ]),
    ...Arr.map(pack(exclusive, EXCLUSIVE_ENGINES), (bin, i) => ({
      id: `x${i + 1}`,
      suite: "docker" as const,
      filters: bin.files,
      files: bin.files.length,
      weight: bin.weight,
    })),
  ];
};

/** Line prefix emitted by `alloco-test` with container telemetry JSON. */
const TELEMETRY_PREFIX = "alloco-telemetry ";

const Telemetry = Schema.Struct({
  wallSeconds: Schema.Finite,
  setupSeconds: Schema.Finite,
  cpuSeconds: Schema.NullOr(Schema.Finite),
  memoryPeakMiB: Schema.NullOr(Schema.Finite),
  dockerMiB: Schema.NullOr(Schema.Finite),
  srvMiB: Schema.NullOr(Schema.Finite),
  tmpMiB: Schema.NullOr(Schema.Finite),
});
export type Telemetry = typeof Telemetry.Type;
const decodeTelemetry = Schema.decodeUnknownOption(Schema.fromJsonString(Telemetry));

// oxlint-disable-next-line no-control-regex -- ANSI escapes are control characters.
const ANSI = /\u001b\[[0-9;]*m/gu;
const plain = (line: string) => line.replace(ANSI, "");

export const telemetryOf = (lines: ReadonlyArray<string>) =>
  Option.getOrUndefined(
    Option.flatMap(
      Arr.findLast(lines, (line) => plain(line).startsWith(TELEMETRY_PREFIX)),
      (line) => decodeTelemetry(plain(line).slice(TELEMETRY_PREFIX.length)),
    ),
  );

const TESTS = /^\s*Tests\s+(.+?)\s+\(\d+\)\s*$/u;
const COUNT = /(\d+) (passed|failed|skipped|todo)/gu;

export interface Counts {
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
}

export const countsOf = (lines: ReadonlyArray<string>): Counts | undefined => {
  const totals = Arr.flatMap(lines, (line) => {
    const found = TESTS.exec(plain(line));
    return found === null ? [] : [found[1] ?? ""];
  });
  if (totals.length === 0) return undefined;
  const counts = { passed: 0, failed: 0, skipped: 0 };
  for (const total of totals) {
    for (const [, n, kind] of total.matchAll(COUNT)) {
      if (kind === "passed" || kind === "failed") counts[kind] += Number(n);
      else counts.skipped += Number(n);
    }
  }
  return counts;
};

export const privilegedOf = (lines: ReadonlyArray<string>) =>
  Option.getOrUndefined(
    Option.map(
      Arr.findLast(lines, (line) => plain(line).includes("Privileged rows:")),
      (line) => Str.trim(plain(line).replace(/^.*Privileged rows:/u, "")),
    ),
  );

const LAB_RESULT = /^\s*([✓×↓])\s.*?([\w-]+\.(?:docker|recipes)\.test\.ts)(.*)$/u;

export const progressOf = (line: string) => {
  const text = plain(line);
  if (text.startsWith("alloco-test:")) return text;
  const found = LAB_RESULT.exec(text);
  return found === null ? undefined : `${found[1]} ${found[2]}${found[3]}`;
};

export const seconds = (ms: number) => {
  const total = Math.round(ms / 1000);
  return total < 60
    ? `${total}s`
    : `${Math.floor(total / 60)}m${String(total % 60).padStart(2, "0")}s`;
};

const mib = (value: number | null | undefined) =>
  value === null || value === undefined
    ? "?"
    : value >= 1024
      ? `${(value / 1024).toFixed(1)} GiB`
      : `${Math.round(value)} MiB`;

export interface Ended {
  readonly job: Job;
  readonly code: number;
  readonly ms: number;
  readonly counts: Counts | undefined;
  readonly telemetry: Telemetry | undefined;
}

const testsCell = (counts: Counts | undefined) =>
  counts === undefined
    ? "?"
    : Arr.join(
        Arr.filter(
          [
            counts.failed > 0 ? `${counts.failed} failed` : "",
            `${counts.passed} passed`,
            counts.skipped > 0 ? `${counts.skipped} skipped` : "",
          ],
          Str.isNonEmpty,
        ),
        ", ",
      );

export const table = (ended: ReadonlyArray<Ended>) => {
  const header = [
    "job",
    "suite",
    "files",
    "status",
    "wall",
    "setup",
    "tests",
    "cpu",
    "mem peak",
    "/var/lib/docker",
    "/srv",
    "/tmp",
  ];
  const rows = Arr.map(ended, ({ job, code, ms, counts, telemetry }) => [
    job.id,
    job.suite,
    job.files === 0 ? "-" : String(job.files),
    code === 0 ? "ok" : `exit ${code}`,
    seconds(ms),
    telemetry === undefined ? "?" : seconds(telemetry.setupSeconds * 1000),
    testsCell(counts),
    telemetry?.cpuSeconds === null || telemetry === undefined
      ? "?"
      : `${Math.round(telemetry.cpuSeconds)}s`,
    mib(telemetry?.memoryPeakMiB),
    mib(telemetry?.dockerMiB),
    mib(telemetry?.srvMiB),
    mib(telemetry?.tmpMiB),
  ]);
  const widths = Arr.map(header, (_, column) =>
    Math.max(...Arr.map([header, ...rows], (row) => (row[column] ?? "").length)),
  );
  return Arr.join(
    Arr.map([header, ...rows], (row) =>
      Str.trimEnd(
        Arr.join(
          Arr.map(row, (cell, column) => cell.padEnd(widths[column] ?? 0)),
          "  ",
        ),
      ),
    ),
    "\n",
  );
};
