import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";

import * as DindPlan from "./DindPlan.ts";

const lab = (name: string) => `${DindPlan.LABS_DIR}/${name}${DindPlan.LAB_SUFFIX}`;

const LABS = Arr.map(
  [
    "BackupS3",
    "BuildDisks",
    "Builds",
    "Conformance",
    "Gateway",
    "GatewayFence",
    "Hardening",
    "InstallDrill",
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
    "Wake",
    "WorkerRecovery",
  ],
  lab,
);

const parsed = (args: ReadonlyArray<string>) => {
  const options = DindPlan.parse(args);
  if (typeof options === "string") return assert.fail(options);
  return options;
};

describe("app/DindPlan", () => {
  it("reads --jobs and its value apart from the filters, in every spelling", () => {
    for (const args of [
      ["--jobs", "3", "Gateway"],
      ["-j", "3", "Gateway"],
      ["--jobs=3", "--", "Gateway"],
    ]) {
      const options = parsed(args);
      assert.deepStrictEqual(
        [options.jobs, options.filters, options.suites],
        [3, ["Gateway"], ["docker"]],
      );
    }
    assert.isUndefined(parsed(["--all"]).jobs);
    assert.deepStrictEqual(parsed([]).suites, ["root", "docker"]);
  });

  it("refuses a --jobs that is not a whole number from 1, and filters with --root", () => {
    assert.include(DindPlan.parse(["--jobs"]), "needs a number");
    assert.include(DindPlan.parse(["--jobs", "0"]), "whole number");
    assert.include(DindPlan.parse(["-j", "two"]), "whole number");
    assert.include(DindPlan.parse(["--all", "Gateway"]), "drop --root");
    assert.include(DindPlan.parse(["--fast"]), "unknown flag --fast");
  });

  it("packs the longest files first into the lightest shard, every file exactly once", () => {
    const bins = DindPlan.pack(LABS, 4);
    assert.strictEqual(bins.length, 4);
    assert.sameMembers(
      Arr.flatMap(bins, (bin) => bin.files),
      LABS,
    );
    const weights = Arr.map(bins, (bin) => bin.weight);
    const total = Arr.reduce(LABS, 0, (sum, file) => sum + DindPlan.weightOf(file));
    assert.strictEqual(
      Arr.reduce(weights, 0, (sum, weight) => sum + weight),
      total,
    );
    // LPT: within a third of the best split, and here within one short file of it.
    assert.isAtMost(Math.max(...weights), Math.ceil(total / 4) + 12);
    assert.include(bins[0]?.files ?? [], lab("Updater"), "the longest file goes first");
    assert.include(bins[1]?.files ?? [], lab("BuildDisks"));
  });

  it("runs every suite in one engine at one job, or with one lab file picked", () => {
    const serial = DindPlan.plan(parsed(["--all", "--jobs", "1"]), LABS, 16);
    assert.deepStrictEqual(
      Arr.map(serial, (job) => [job.id, job.suites]),
      [["", ["root", "docker"]]],
    );
    const one = DindPlan.plan(parsed(["BuildDisks"]), LABS, 16);
    assert.deepStrictEqual(
      Arr.map(one, (job) => [job.id, job.filters, job.files]),
      [["", ["BuildDisks"], 1]],
    );
    const explicit = DindPlan.plan(parsed(["--jobs", "4", "BuildDisks"]), LABS, 16);
    assert.strictEqual(explicit.length, 1);
  });

  it("runs the files that share an engine side by side, the others in two of their own", () => {
    const all = DindPlan.plan(parsed(["--all", "--jobs", "4"]), LABS, 2);
    assert.deepStrictEqual(
      Arr.map(all, (job) => job.id),
      ["root", "pool", "x1", "x2"],
    );
    assert.deepStrictEqual(all[0]?.filters, [], "test:root runs every root row");
    const pool = all[1]?.filters ?? [];
    assert.deepStrictEqual(pool.slice(0, 2), ["--fileParallelism", "--maxWorkers=4"]);
    assert.strictEqual(all[1]?.files, 16);
    const exclusive = Arr.flatMap(all.slice(2), (job: DindPlan.Job) => job.filters);
    assert.sameMembers(
      exclusive,
      Arr.map(["Gateway", "GatewayFence", "Hardening", "InstallDrill", "Wake"], lab),
    );
    assert.sameMembers([...pool.slice(2), ...exclusive], LABS, "every lab file, exactly once");
    assert.isNotEmpty(
      Arr.filter(all.slice(2), (job) => job.filters.includes(lab("Gateway"))),
      "the longest file needing its own engine leads one",
    );
  });

  it("puts a file no list names in an engine of its own, and picks only what filters name", () => {
    const fresh = DindPlan.plan(parsed(["--docker", "-j", "4"]), [...LABS, lab("Brand")], 8);
    assert.isTrue(
      Arr.some(fresh, (job) => job.id.startsWith("x") && job.filters.includes(lab("Brand"))),
    );
    const volumes = DindPlan.plan(parsed(["-j", "4", "Volumes"]), LABS, 8);
    assert.deepStrictEqual(
      Arr.map(volumes, (job) => [job.id, job.filters]),
      [["pool", ["--fileParallelism", "--maxWorkers=2", lab("QuietVolumes"), lab("Volumes")]]],
    );
    const gateways = DindPlan.plan(parsed(["--docker", "--canary", "-j", "8", "Gateway"]), LABS, 2);
    assert.deepStrictEqual(
      Arr.map(gateways, (job) => [job.id, job.filters]),
      [
        ["canary", ["Gateway"]],
        ["x1", [lab("Gateway")]],
        ["x2", [lab("GatewayFence")]],
      ],
    );
  });

  it("defaults to one file per CPU at once, at most 6, and keeps Vitest options in one engine", () => {
    assert.deepStrictEqual(Arr.map([1, 2, 3, 8, 64], DindPlan.defaultJobs), [1, 2, 3, 6, 6]);
    assert.strictEqual(DindPlan.plan(parsed(["--docker"]), LABS, 1).length, 1);
    assert.include(
      DindPlan.plan(parsed(["--docker"]), LABS, 3)[0]?.filters ?? [],
      "--maxWorkers=3",
    );
    const options = DindPlan.plan(
      parsed(["--docker", "-j", "4", "--", "Runs", "-t", "stops"]),
      LABS,
      8,
    );
    assert.deepStrictEqual(
      Arr.map(options, (job) => job.filters),
      [["Runs", "-t", "stops"]],
    );
    const insensitive = DindPlan.plan(
      parsed(["--docker", "-j", "4", "Builds", "Updater", "quota"]),
      LABS,
      8,
    );
    assert.deepStrictEqual(
      Arr.map(insensitive, (job) => job.filters),
      [["--fileParallelism", "--maxWorkers=3", lab("Builds"), lab("Quota"), lab("Updater")]],
    );
    const byLine = DindPlan.plan(
      parsed(["--docker", "-j", "4", `${lab("BuildDisks")}:468`]),
      LABS,
      8,
    );
    assert.deepStrictEqual(
      Arr.map(byLine, (job) => job.filters),
      [[`${lab("BuildDisks")}:468`]],
    );
  });

  it("reads tests, root rows and telemetry from a container's output, colours and all", () => {
    const lines = [
      "alloco-integration: running test:root",
      "\u001b[2m      Tests \u001b[22m 1 failed | 55 passed | 2 skipped (58)",
      " Privileged rows: 13/13 root, 0/6 unprivileged ran",
      "      Tests  21 passed (21)",
      'alloco-telemetry {"wallSeconds":200,"setupSeconds":41,"cpuSeconds":812.5,"memoryPeakMiB":3100,"dockerMiB":2400,"srvMiB":0,"tmpMiB":null}',
    ];
    assert.deepStrictEqual(DindPlan.countsOf(lines), { passed: 76, failed: 1, skipped: 2 });
    assert.isUndefined(DindPlan.countsOf(["no summary"]));
    assert.strictEqual(DindPlan.privilegedOf(lines), "13/13 root, 0/6 unprivileged ran");
    assert.deepInclude(DindPlan.telemetryOf(lines), { cpuSeconds: 812.5, tmpMiB: null });
    assert.isUndefined(DindPlan.telemetryOf(["alloco-telemetry {broken"]));
  });

  it("shows a lab file's result and the container's stages as progress, nothing else", () => {
    assert.strictEqual(
      DindPlan.progressOf(
        " \u001b[32m✓\u001b[39m |docker| packages/server/src/app/docker-labs/Hardening.docker.test.ts (1 test) 5692ms",
      ),
      "✓ Hardening.docker.test.ts (1 test) 5692ms",
    );
    assert.strictEqual(
      DindPlan.progressOf("alloco-integration: installing"),
      "alloco-integration: installing",
    );
    assert.isUndefined(DindPlan.progressOf("[00:03:49.840] INFO (#8): build main"));
  });

  it("tabulates each engine with what it measured", () => {
    const rendered = DindPlan.table([
      {
        job: { id: "s1", suites: ["docker"], filters: [], files: 5, weight: 145 },
        code: 0,
        ms: 252_000,
        counts: { passed: 12, failed: 0, skipped: 0 },
        telemetry: {
          wallSeconds: 250,
          setupSeconds: 41,
          cpuSeconds: 812.4,
          memoryPeakMiB: 3174,
          dockerMiB: 2400,
          srvMiB: 0,
          tmpMiB: 12,
        },
      },
      {
        job: { id: "root", suites: ["root"], filters: [], files: 0, weight: 0 },
        code: 1,
        ms: 61_000,
        counts: undefined,
        telemetry: undefined,
      },
    ]);
    const [header, s1, root] = rendered.split("\n");
    assert.match(header ?? "", /^job\s+suites\s+files\s+status\s+wall/u);
    assert.match(
      s1 ?? "",
      /^s1\s+docker\s+5\s+ok\s+4m12s\s+41s\s+12 passed\s+812s\s+3\.1 GiB\s+2\.3 GiB\s+0 MiB\s+12 MiB$/u,
    );
    assert.match(root ?? "", /^root\s+root\s+-\s+exit 1\s+1m01s\s+\?/u);
  });
});
