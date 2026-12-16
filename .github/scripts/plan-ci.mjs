import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeURL from "node:url";

import { previousChecks } from "./previous-checks.mjs";

const full = {
  check_mode: "full",
  tests: ["*"],
  deep: true,
  root: true,
  smoke: true,
  image_alloco: true,
  image_gateway: true,
  cli: true,
  labs: ["*"],
};

const labDir = "packages/server/src/app/docker-labs/";
const lab = (name) => labDir + name + ".docker.test.ts";
const unique = (files) => [...new Set(files)].sort((a, b) => a.localeCompare(b));

// The selectors are Vitest file filters. Only known test entrypoints qualify.
// A missing test (including the old side of a rename) must not disappear into a filter.
export function plan(files, exists = NodeFS.existsSync) {
  return files.length ? affected(files, exists) : full;
}

function selection(file, exists) {
  if (file.endsWith(".md")) return {};
  if (/^packages\/server\/src\/app\/docker-labs\/[\w-]+\.docker\.test\.ts$/u.test(file)) {
    return exists(file) ? { labs: [file] } : full;
  }
  if (file === labDir + "VolumeTrees.ts")
    return { labs: ["RestoreTree", "Snapshots", "VolumeTransfer"].map(lab) };
  if (/\.(docker|recipes)\.test\.ts$/u.test(file)) return full;
  if (
    /^(packages\/(contract|panel|server)\/src|oxlint)\/[\w./-]+\.test\.ts$/u.test(file) ||
    /^packages\/panel\/src\/[\w./-]+\.dom\.test\.tsx$/u.test(file)
  ) {
    // Root rows are mixed into ordinary server tests. Keep the exact inventory check.
    return exists(file) ? { tests: [file], root: file.startsWith("packages/server/") } : full;
  }
  if (file.startsWith("packages/panel/e2e/") || file === "packages/panel/playwright.config.ts")
    return { smoke: true };
  if (file.startsWith("packages/panel/src/") || file.startsWith("packages/panel/public/"))
    return { tests: ["packages/panel/src/"], smoke: true, image_alloco: true };
  // Subprocess tests load the CLI by path. Updater and InstallDrill run the
  // system CLI in containers, so changes there still take the full path.
  if (/^packages\/server\/src\/cli\/(api|recipe)\//u.test(file))
    return {
      tests: ["packages/server/src/cli/", "Cli.test.ts", "CliArgv.test.ts"],
      cli: true,
      image_alloco: true,
    };
  if (file === "docker/gateway.Dockerfile")
    return {
      tests: ["packages/server/src/system/Dockerfiles.test.ts"],
      image_gateway: true,
      labs: ["*"],
    };
  return full;
}

function affected(files, exists) {
  const jobs = files.map((file) => selection(file, exists));
  if (jobs.includes(full)) return full;
  const labs = jobs.flatMap((job) => job.labs ?? []);
  return {
    check_mode: files.every((file) => file.endsWith(".md")) ? "format" : "full",
    tests: unique(jobs.flatMap((job) => job.tests ?? [])),
    deep: false,
    root: jobs.some((job) => job.root),
    smoke: jobs.some((job) => job.smoke),
    image_alloco: jobs.some((job) => job.image_alloco),
    image_gateway: jobs.some((job) => job.image_gateway),
    cli: jobs.some((job) => job.cli),
    labs: labs.includes("*") ? ["*"] : unique(labs),
  };
}

function git(args, cwd = NodeProcess.cwd()) {
  return NodeChildProcess.execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 15_000,
  });
}

// Count both sides of renames, including moves out of shared code.
function diff(base, cwd) {
  return git(["diff", "--no-renames", "--name-only", "-z", base, "HEAD", "--"], cwd)
    .split("\0")
    .filter(Boolean);
}

export function changedFiles(base, cwd = NodeProcess.cwd()) {
  if (!base) return [];
  try {
    return diff(base, cwd);
  } catch {
    return [];
  }
}

// A stacked PR may be merged into another synthetic merge. The event's base SHA
// need not be present at depth two. Always compare the trees actually checked out.
export function pullRequest(head, cwd) {
  if (!head) return {};
  try {
    const [base, second, extra] = git(["show", "-s", "--format=%P", "HEAD"], cwd).trim().split(" ");
    if (second !== head || extra) return {};
    const tree = (ref) => git(["rev-parse", ref + "^{tree}"], cwd);
    return { base, checkpoint: tree(head) === tree("HEAD") ? head : "" };
  } catch {
    return {};
  }
}

// Only use a previous head when its full job ran on that exact tree. Static
// checks, root rows and versioned artifacts always follow the whole PR plan.
export function incremental(jobs, delta, passed) {
  const next = { ...jobs };
  if (passed.has("Labs (1)") && passed.has("Labs (2)") && jobs.labs[0] === "*")
    next.labs = delta.labs;
  if (passed.has("Browser (1/2)") && passed.has("Browser (2/2)") && !delta.smoke)
    next.smoke = false;
  if (
    ["Unit tests (1/3)", "Unit tests (2/3)", "Unit tests (3/3)", "Deep tests"].every((name) =>
      passed.has(name),
    ) &&
    jobs.tests[0] === "*"
  ) {
    next.tests = delta.tests;
    next.deep = delta.deep;
  }
  return next;
}

export function sincePrevious(jobs, previous, cwd = NodeProcess.cwd()) {
  const { before, passed } = previous;
  try {
    git(["fetch", "--quiet", "--no-tags", "--depth=1", "origin", before], cwd);
    // Unlike the PR diff, identical trees are meaningful here. A failed
    // comparison is never equivalent to zero changes.
    const delta = diff(before, cwd);
    return incremental(
      jobs,
      affected(delta, (file) => NodeFS.existsSync(NodePath.join(cwd, file))),
      passed,
    );
  } catch {
    console.log("Previous tree unavailable. Using the whole PR.");
    return jobs;
  }
}

if (import.meta.url === NodeURL.pathToFileURL(NodeProcess.argv[1]).href) {
  const { PR_HEAD_SHA, GITHUB_OUTPUT, GITHUB_STEP_SUMMARY } = NodeProcess.env;
  const { base, checkpoint = "" } = pullRequest(PR_HEAD_SHA);
  const files = changedFiles(base);
  const jobs = plan(files);
  const previous =
    files.length && jobs.check_mode === "full" && !files.some((file) => file.startsWith(".github/"))
      ? previousChecks()
      : undefined;
  const selected = previous ? sincePrevious(jobs, previous) : jobs;
  const outputs = {
    ...selected,
    checkpoint,
    unit: selected.tests.length > 0,
    docker: selected.labs.length > 0,
  };
  const lines = Object.entries(outputs).map(
    ([key, value]) => key + "=" + (Array.isArray(value) ? JSON.stringify(value) : value),
  );
  const result = lines.join("\n") + "\n";
  if (GITHUB_OUTPUT) NodeFS.appendFileSync(GITHUB_OUTPUT, result);
  const summary =
    [
      "### Test plan",
      "",
      files.length
        ? "Compared " + files.length + " paths against " + base
        : "No usable PR diff. Running everything.",
      previous
        ? "Full results available from " + previous.url + " for " + [...previous.passed].join(", ")
        : "",
      ...lines.map((line) => "- " + line),
    ].join("\n") + "\n";
  if (GITHUB_STEP_SUMMARY) NodeFS.appendFileSync(GITHUB_STEP_SUMMARY, summary);
  NodeProcess.stdout.write(summary);
}
