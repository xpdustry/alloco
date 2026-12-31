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

const labDir = "packages/labs/src/containerd/";
const lab = (name) => labDir + name + ".containerd.test.ts";
const unique = (files) => [...new Set(files)].sort((a, b) => a.localeCompare(b));

// The selectors are Vitest file filters. Only known test entrypoints qualify.
// A missing test (including the old side of a rename) must not disappear into a filter.
export function plan(files, exists = NodeFS.existsSync) {
  return files.length ? withoutBrowser(affected(files, exists), files) : full;
}

export const NODE_CODE = [
  "packages/cli/",
  "packages/core/",
  "packages/labs/",
  "packages/mcp/",
  "packages/runtime/",
  "packages/server/",
  "packages/worker/",
  "scripts/",
];
const nodeCode = (file) => NODE_CODE.some((dir) => file.startsWith(dir));

/** The parts of the node's code that the panel's browser suite sees. */
export const PANEL_NODE = [
  /^packages\/server\/src\/api\//u,
  /^packages\/labs\/src\/ServeFake\.ts$/u,
  /^packages\/\w+\/src\/(?:[\w-]+\/)*Fake\w*\.ts$/u,
];
const browserInput = (file) =>
  (!nodeCode(file) && !file.endsWith(".md")) || PANEL_NODE.some((path) => path.test(file));

// A pull request that changes only server code past the API leaves the panel to master,
// which runs everything.
function withoutBrowser(jobs, files) {
  return jobs.smoke && !files.some(browserInput) ? { ...jobs, smoke: false } : jobs;
}

// Root rows are mixed into ordinary node tests. Keep the exact inventory check.
const testItself = (file) => ({ tests: [file], root: nodeCode(file) });

// The first match decides, and a file that matches nothing runs everything.
// plan-ci.test.mjs fails when a rule matches no file, or selects a test that is gone.
export const RULES = [
  // The node image ships the licences of what the panel bundles.
  [/^packages\/panel\/THIRD_PARTY\.md$/u, () => ({ image_alloco: true })],
  [/\.md$/u, () => ({})],
  // The GitHub Action has a workflow of its own (action.yaml); here it only needs static checks.
  [/^action\.yml$/u, () => ({})],
  [/^action\//u, () => ({})],
  [/^renovate\.json$/u, () => ({})],
  [
    /^packages\/labs\/src\/containerd\/[\w-]+\.containerd\.test\.ts$/u,
    (file) => ({ labs: [file] }),
  ],
  [
    /^packages\/labs\/src\/containerd\/BuildGit\.ts$/u,
    () => ({ labs: ["BuildDisks", "Builds"].map(lab) }),
  ],
  [
    /^packages\/labs\/src\/containerd\/VolumeTrees\.ts$/u,
    () => ({ labs: ["Snapshots", "VolumeTransfer"].map(lab) }),
  ],
  [/\.recipes\.test\.ts$/u, () => full],
  [/^packages\/\w+\/src\/[\w./-]+\.test\.ts$/u, testItself],
  [/^oxlint\/[\w./-]+\.test\.ts$/u, testItself],
  [/^packages\/panel\/e2e\//u, () => ({ smoke: true })],
  [/^packages\/panel\/playwright\.config\.ts$/u, () => ({ smoke: true })],
  [/^packages\/panel\/src\//u, panelSource],
  [/^packages\/panel\/public\//u, panelSource],
  // InstallDrill and the Updater labs run the unified CLI in the checkout image, including
  // command registration. Commands made from the contract's endpoints change with
  // packages/contract, which runs everything.
  [
    /^packages\/cli\/src\//u,
    () => ({
      tests: [
        "packages/cli/src/",
        "packages/labs/src/node/BootProcess.test.ts",
        "packages/labs/src/node/Cli.test.ts",
        "packages/labs/src/node/InstallCli.test.ts",
        "packages/labs/src/node/SecretFlags.test.ts",
        "packages/labs/src/node/CliArgv.test.ts",
        "packages/labs/src/node/SystemCli.test.ts",
      ],
      // It has tests that only run as root.
      root: true,
      cli: true,
      labs: ["InstallDrill", "Updater", "UpdaterKills", "UpdaterRestarts"].map(lab),
      image_alloco: true,
    }),
  ],
  [/^docker\/gateway\.Dockerfile$/u, () => ({ image_gateway: true, labs: ["*"] })],
];

function panelSource() {
  return { tests: ["packages/panel/src/"], smoke: true, image_alloco: true };
}

function selection(file, exists) {
  if (file.endsWith(".test.ts") && !exists(file)) return full;
  const rule = RULES.find(([path]) => path.test(file));
  return rule ? rule[1](file) : full;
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
export const labShards = shards(6);
// WebKit and Firefox run apart, so each job installs only its own browser. `fleet` has the tests
// of a node with many servers, which takes most of a minute to start.
const browserShards = [...shards(3), "fleet", "webkit", "firefox"];

export function matrices(jobs) {
  return {
    unit_shards: jobs.tests[0] === "*" ? unitShards : ["selected"],
    lab_shards: jobs.labs[0] === "*" ? labShards : ["selected"],
    browser_shards: browserShards,
  };
}

// A green full run covers every unchanged input. Reapply the same selectors
// to the tested tree delta, including the build and root requirements.
// With partial results, reuse only complete suites. Keep root, static and builds.
export function incremental(jobs, delta, passed, green = false) {
  const complete = (name, shards) => shards.every((shard) => passed.has(name + " (" + shard + ")"));
  const labs = complete("Labs", labShards);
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
    run_labs: selected.labs.length > 0,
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
