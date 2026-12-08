/** Pure CLI parsing, container scheduling, and output/telemetry parsing for `Dind.ts`. */
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

export const USAGE = `pnpm test:integration [--root] [--docker] [--canary] [--all] [--jobs N] [--clean] [--no-cache] [-- FILTER...]

  --root        pnpm test:root: the unit suite as root, every root row
  --docker      pnpm test:docker: the real-Docker labs, FILTERs picking their files
  --canary      pnpm test:canary: the shipped recipes against their upstreams, FILTERs picking files
  --all         --root and --docker (the default; --docker alone when FILTERs are given)
  -j, --jobs N  lab files run at once in the engine they share, those that need an engine to
                themselves in two more, --root and --canary in containers of their own beside
                them (default: one per CPU, at most 6; 1 runs every suite in one engine, one
                after the other)
  --clean       remove the cached engine data and pnpm stores first
  --no-cache    use throwaway volumes for this run, leaving the cache as it is`;

const SUITES = ["root", "docker", "canary"] as const;
export type Suite = (typeof SUITES)[number];
/** Default suites (canary hits live upstreams, so it only runs when explicitly requested). */
const DEFAULT_SUITES: ReadonlyArray<Suite> = ["root", "docker"];

export interface Options {
  readonly suites: ReadonlyArray<Suite>;
  readonly filters: ReadonlyArray<string>;
  readonly jobs: number | undefined;
  readonly clean: boolean;
  readonly throwaway: boolean;
  readonly help: boolean;
}

const FLAGS = ["--root", "--docker", "--canary", "--all", "--clean", "--no-cache", "-h", "--help"];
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

const suitesOf = (
  flags: ReadonlyArray<string>,
  filters: ReadonlyArray<string>,
): ReadonlyArray<Suite> | string => {
  const all = flags.includes("--all");
  const named = Arr.filter(
    SUITES,
    (suite) => (all && DEFAULT_SUITES.includes(suite)) || flags.includes(`--${suite}`),
  );
  if (named.includes("root") && filters.length > 0) {
    return "filters pick lab files, and test:root runs every root row: drop --root and --all";
  }
  if (named.length > 0) return named;
  return filters.length > 0 ? ["docker"] : DEFAULT_SUITES;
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
  const parts = split(args);
  if (typeof parts === "string") return parts;
  const { flags, filters } = parts;
  const unknown = Arr.findFirst(flags, (flag) => !FLAGS.includes(flag));
  if (Option.isSome(unknown)) return `unknown flag ${unknown.value}`;
  const suites = suitesOf(flags, filters);
  if (typeof suites === "string") return suites;
  const jobs = jobsOf(parts.jobs);
  if (typeof jobs === "string") return jobs;
  return {
    suites,
    filters,
    jobs,
    clean: flags.includes("--clean"),
    throwaway: flags.includes("--no-cache"),
    help: flags.some((flag) => flag === "-h" || flag === "--help"),
  };
};

export const LABS_DIR = "packages/server/src/app/docker-labs";
export const LAB_SUFFIX = ".docker.test.ts";

/** Approximate durations (seconds) used to LPT-pack exclusive lab files across engines. */
const WEIGHTS: Readonly<Record<string, number>> = {
  Updater: 101,
  BuildDisks: 99,
  Gateway: 90,
  Runs: 80,
  InstallDrill: 50,
  Wake: 44,
  Builds: 43,
  Network: 32,
  StorageFailures: 28,
  ManagedFiles: 26,
  Quota: 22,
  Conformance: 18,
  QuietVolumes: 16,
  WorkerRecovery: 14,
  Memory: 12,
  RestoreTree: 12,
  Hardening: 11,
  Volumes: 11,
  GatewayFence: 10,
  NodeContainer: 7,
};
const UNLISTED_WEIGHT = 12;

const nameOf = (file: string) => Str.split(file, "/").at(-1)?.replace(LAB_SUFFIX, "") ?? "";

export const weightOf = (file: string) => WEIGHTS[nameOf(file)] ?? UNLISTED_WEIGHT;

// Matches Vitest's case-insensitive substring file filtering.
const picked = (files: ReadonlyArray<string>, filters: ReadonlyArray<string>) =>
  filters.length === 0
    ? files
    : Arr.filter(files, (file) => {
        const lower = file.toLowerCase();
        return Arr.some(filters, (filter) => lower.includes(filter.toLowerCase()));
      });

const isPassthroughFilter = (filter: string) => filter.startsWith("-") || filter.includes(":");

/** Longest-processing-time (LPT) bin packing across at most `shards` bins, dropping empty bins. */
export const pack = (files: ReadonlyArray<string>, shards: number) => {
  const bins = Arr.makeBy(Math.max(1, Math.min(shards, files.length)), () => ({
    files: new Array<string>(),
    weight: 0,
  }));
  const longestFirst = [...files].sort((a, b) => weightOf(b) - weightOf(a) || a.localeCompare(b));
  for (const file of longestFirst) {
    const lightest = bins.reduce((best, bin) => (bin.weight < best.weight ? bin : best));
    lightest.files.push(file);
    lightest.weight += weightOf(file);
  }
  return Arr.filter(bins, (bin) => bin.files.length > 0);
};

/**
 * Lab files safe to run concurrently in one Docker daemon: none binds host ports 80/443 or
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
  "StorageFailures",
  "Updater",
  "Volumes",
  "WorkerRecovery",
]);

const EXCLUSIVE_ENGINES = 2;

export interface Job {
  /** Container/engine suffix: `""` for serial runs, else `pool`, `x1`…, `root`, `canary`. */
  readonly id: string;
  readonly suites: ReadonlyArray<Suite>;
  /** Vitest options and filters passed after `--`. */
  readonly filters: ReadonlyArray<string>;
  readonly files: number;
  readonly weight: number;
}

export const defaultJobs = (parallelism: number) => Math.min(6, Math.max(1, parallelism));

const weighed = (files: ReadonlyArray<string>) =>
  Arr.reduce(files, 0, (sum, file) => sum + weightOf(file));

/**
 * Plans container jobs for `options`: runs `SHARED` lab files concurrently in `pool`, LPT-packs
 * exclusive files across `x1`/`x2`, and runs `root`/`canary` in separate containers unless
 * `--jobs 1` or passthrough/unmatched filters keep everything in one engine.
 */
export const plan = (
  options: Options,
  labFiles: ReadonlyArray<string>,
  parallelism: number,
): ReadonlyArray<Job> => {
  const docker = options.suites.includes("docker");
  const files = docker ? picked(labFiles, options.filters) : [];
  const splittable = files.length > 0 && !Arr.some(options.filters, isPassthroughFilter);
  const jobs = options.jobs ?? defaultJobs(parallelism);
  const engines = splittable ? Math.min(files.length, 1 + EXCLUSIVE_ENGINES) : 1;
  if (jobs === 1 || engines + options.suites.length - 1 <= 1) {
    return [
      {
        id: "",
        suites: options.suites,
        filters: options.filters,
        files: files.length,
        weight: weighed(files),
      },
    ];
  }
  const shared = Arr.filter(files, (file) => SHARED.has(nameOf(file)));
  const exclusive = Arr.filter(files, (file) => !SHARED.has(nameOf(file)));
  const workers = Math.min(jobs, shared.length);
  const labs: ReadonlyArray<Job> = !docker
    ? []
    : !splittable
      ? [
          {
            id: "pool",
            suites: ["docker"],
            filters: options.filters,
            files: files.length,
            weight: weighed(files),
          },
        ]
      : [
          ...(shared.length === 0
            ? []
            : [
                {
                  id: "pool",
                  suites: ["docker"],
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
            suites: ["docker"] as const,
            filters: bin.files,
            files: bin.files.length,
            weight: bin.weight,
          })),
        ];
  const others = Arr.map(
    Arr.filter(options.suites, (suite) => suite !== "docker"),
    (suite): Job => ({
      id: suite,
      suites: [suite],
      filters: suite === "canary" ? options.filters : [],
      files: 0,
      weight: 0,
    }),
  );
  return [...others, ...labs];
};

/** Line prefix emitted by `alloco-integration` with container telemetry JSON. */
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

const LAB_RESULT = /^\s*([✓×↓])\s.*?([\w-]+\.(?:docker|canary)\.test\.ts)(.*)$/u;

export const progressOf = (line: string) => {
  const text = plain(line);
  if (text.startsWith("alloco-integration:")) return text;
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
    "suites",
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
    job.id === "" ? "-" : job.id,
    Arr.join(job.suites, "+"),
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
