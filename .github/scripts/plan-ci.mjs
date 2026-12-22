import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeURL from "node:url";

import { mergedChecks, previousChecks } from "./previous-checks.mjs";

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
  return files.length ? withoutBrowser(affected(files, exists), files) : full;
}

// The browser suite drives the built panel against a node over fakes. It sees the server
// through its API, the fakes and what the panel's types are generated from. Anything else
// outside the server package but docs (the panel, the contract, dependencies, CI) keeps it.
const browserInput = (file) =>
  file.startsWith("packages/server/src/api/") ||
  (!file.startsWith("packages/server/") && !file.endsWith(".md")) ||
  /^packages\/server\/src\/(?:[\w-]+\/)*(?:ServeFake|Fake\w*)\.ts$/u.test(file);

// A pull request that changes only server code past the API leaves the panel to master,
// which runs everything.
function withoutBrowser(jobs, files) {
  return jobs.smoke && !files.some(browserInput) ? { ...jobs, smoke: false } : jobs;
}

function selection(file, exists) {
  // Bundled into both the server image (`Bundle.ts`) and standalone CLI (`BuildCli.ts`).
  if (file.startsWith(".agents/skills/")) {
    return {
      tests: ["packages/server/src/mcp/Skills.test.ts", "packages/server/src/app/McpHttp.test.ts"],
      cli: true,
      image_alloco: true,
    };
  }
  if (file.endsWith(".md")) return {};
  // The GitHub Action has a workflow of its own (action.yaml); here it only needs static checks.
  if (file === "action.yml" || file.startsWith("action/")) return {};
  if (/^packages\/server\/src\/app\/docker-labs\/[\w-]+\.docker\.test\.ts$/u.test(file)) {
    return exists(file) ? { labs: [file] } : full;
  }
  if (file === labDir + "BuildGit.ts") return { labs: ["BuildDisks", "Builds"].map(lab) };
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
  // InstallDrill invokes the unified CLI in the checkout image, including
  // command registration. Updater calls the system CLI directly.
  if (/^packages\/server\/src\/cli\/(api|recipe)\//u.test(file))
    return {
      tests: [
        "packages/server/src/cli/",
        "Cli.test.ts",
        "CliArgv.test.ts",
        "packages/server/src/app/Parity.test.ts",
      ],
      cli: true,
      labs: [lab("InstallDrill")],
      image_alloco: true,
    };
  if (file === "docker/gateway.Dockerfile")
    return {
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
    check_mode: files.every((file) => file.endsWith(".md") && !file.startsWith(".agents/skills/"))
      ? "format"
      : "full",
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
    return second === head && !extra ? { base } : {};
  } catch {
    return {};
  }
}

// Full suites name the commit they checked out. Later runs fetch it and test
// only the difference, whatever the PR head was.
export function checkpoint(cwd) {
  try {
    return git(["rev-parse", "HEAD"], cwd).trim();
  } catch {
    return "";
  }
}

// Keep matrix sizes and the set of successes needed for reuse together.
const shards = (count) => Array.from({ length: count }, (_, index) => index + 1 + "/" + count);
const unitShards = shards(3);
export const dockerShards = shards(5);
// The touch projects (WebKit iPhone and iPad) run apart so only they install WebKit.
const browserShards = [...shards(2), "touch"];

export function matrices(jobs) {
  return {
    unit_shards: jobs.tests[0] === "*" ? unitShards : ["selected"],
    lab_shards: jobs.labs[0] === "*" ? dockerShards : ["selected"],
    browser_shards: browserShards,
  };
}

// A green full run covers every unchanged input. Reapply the same selectors
// to the tested tree delta, including the build and root requirements.
// With partial results, reuse only complete suites. Keep root, static and builds.
export function incremental(jobs, delta, passed, green = false) {
  const complete = (name, shards) => shards.every((shard) => passed.has(name + " (" + shard + ")"));
  const labs = complete("Labs", dockerShards);
  const browser = complete("Browser", browserShards);
  const units = complete("Unit tests", unitShards) && passed.has("Deep tests");
  if (green && units && browser && labs) return delta;

  const next = { ...jobs };
  if (labs && jobs.labs[0] === "*") next.labs = delta.labs;
  if (browser && !delta.smoke) next.smoke = false;
  if (units && jobs.tests[0] === "*") {
    next.tests = delta.tests;
    next.deep = delta.deep;
  }
  return next;
}

export function sincePrevious(jobs, previous, cwd = NodeProcess.cwd()) {
  const { before, passed, merged = false } = previous;
  try {
    git(["fetch", "--quiet", "--no-tags", "--depth=1", "origin", before], cwd);
    // Unlike the PR diff, identical trees are meaningful here. A failed
    // comparison is never equivalent to zero changes.
    const delta = diff(before, cwd);
    if (merged && !delta.length) console.log("Master has the tree tested in " + previous.url);
    // Compare CI inputs to the tested tree, including deletions and base changes.
    if (delta.some((file) => file.startsWith(".github/"))) return jobs;
    const changed = affected(delta, (file) => NodeFS.existsSync(NodePath.join(cwd, file)));
    return incremental(
      jobs,
      merged ? changed : withoutBrowser(changed, delta),
      passed,
      // A PR keeps static checks and builds tied to its own run. Master builds
      // nothing it publishes, so the exact green tree needs nothing more.
      previous.green && (merged || delta.length > 0),
    );
  } catch {
    console.log("Previous tree unavailable. Using the whole PR.");
    return jobs;
  }
}

export function planPush(files, lookup = previousChecks, cwd = NodeProcess.cwd()) {
  const jobs = plan(files, (file) => NodeFS.existsSync(NodePath.join(cwd, file)));
  const previous =
    files.length && (jobs.smoke || jobs.tests[0] === "*" || jobs.labs[0] === "*")
      ? lookup()
      : undefined;
  return { selected: previous ? sincePrevious(jobs, previous, cwd) : jobs, previous };
}

// A squash merge reuses the merged PR's complete suites on the tree it tested.
export function planMerge(lookup = mergedChecks, cwd = NodeProcess.cwd()) {
  const previous = lookup();
  return {
    selected: previous ? sincePrevious(full, { ...previous, merged: true }, cwd) : full,
    previous,
  };
}

export function outputs(selected, tested) {
  return {
    ...selected,
    ...matrices(selected),
    checkpoint: tested,
    unit: selected.tests.length > 0,
    docker: selected.labs.length > 0,
  };
}

if (NodeProcess.argv[1] && import.meta.url === NodeURL.pathToFileURL(NodeProcess.argv[1]).href) {
  const { PR_HEAD_SHA, MERGED_SHA, GITHUB_OUTPUT, GITHUB_STEP_SUMMARY } = NodeProcess.env;
  const { base } = pullRequest(PR_HEAD_SHA);
  const files = changedFiles(base);
  const { selected, previous } = MERGED_SHA ? planMerge() : planPush(files);
  const lines = Object.entries(outputs(selected, checkpoint())).map(
    ([key, value]) => key + "=" + (Array.isArray(value) ? JSON.stringify(value) : value),
  );
  const result = lines.join("\n") + "\n";
  if (GITHUB_OUTPUT) NodeFS.appendFileSync(GITHUB_OUTPUT, result);
  const summary =
    [
      "### Test plan",
      "",
      MERGED_SHA
        ? previous
          ? "Merged from #" + previous.pr + ". Compared against its tested merge " + previous.before
          : "No complete green run of the merged PR. Running everything."
        : files.length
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
