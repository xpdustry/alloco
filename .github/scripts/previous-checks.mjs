import * as NodeChildProcess from "node:child_process";
import * as NodeProcess from "node:process";

const sha = /^[\da-f]{40}$/u;
const marker = /^Full suite at ([\da-f]{40})$/u;

// Only a successful, *complete* suite can serve as a baseline. Each marker
// names the commit its job checked out: the PR merge, or an older head with
// the same tree. Targeted runs never extend their own lifetime. Read GitHub's
// job records, not a result file or cache written by the tests.
export function passedChecks(jobs) {
  const passed = new Set();
  const tested = new Set();
  for (const job of jobs) {
    if (job.conclusion !== "success") continue;
    for (const step of job.steps) {
      const match = marker.exec(step.name);
      if (!match || step.conclusion !== "success") continue;
      passed.add(job.name);
      tested.add(match[1]);
    }
  }
  // Every job of a run checks out the same commit. Anything else is doubt.
  return tested.size === 1 ? { before: [...tested][0], passed } : undefined;
}

function api(path) {
  return JSON.parse(
    NodeChildProcess.execFileSync("gh", ["api", path], {
      encoding: "utf8",
      timeout: 8000,
      stdio: ["ignore", "pipe", "pipe"],
    }),
  );
}

const runsPath = (repo, head) =>
  "repos/" + repo + "/actions/workflows/ci.yaml/runs?event=pull_request&head_sha=" + head;
// Pin the attempt whose verdict was read. A rerun started in between must not
// lend its jobs to an earlier conclusion.
const jobsPath = (repo, run) =>
  "repos/" +
  repo +
  "/actions/runs/" +
  run.id +
  "/attempts/" +
  run.run_attempt +
  "/jobs?per_page=100";
// Run numbers increase strictly. Creation times can tie within a second.
const newest = (runs) => runs.toSorted((a, b) => b.run_number - a.run_number);

export function previousChecks(env = NodeProcess.env, request = api) {
  const { PR_BEFORE: before, PR_NUMBER, GITHUB_REPOSITORY: repo, GITHUB_RUN_ATTEMPT } = env;
  if (!sha.test(before) || GITHUB_RUN_ATTEMPT !== "1") return;
  try {
    const runs = request(runsPath(repo, before));
    const candidates = newest(runs.workflow_runs).filter(
      (candidate) =>
        candidate.head_sha === before &&
        candidate.head_repository?.full_name === repo &&
        candidate.pull_requests.some((pr) => String(pr.number) === PR_NUMBER) &&
        ["completed", "in_progress"].includes(candidate.status),
    );
    // A follow-up can arrive before the cancellation gates finish. Read only
    // finished jobs, never combine two attempts, and look past one empty cancellation.
    for (const run of candidates.slice(0, 2)) {
      const { jobs } = request(jobsPath(repo, run));
      const checks = passedChecks(jobs);
      if (checks)
        return {
          ...checks,
          url: run.html_url,
          green: run.status === "completed" && run.conclusion === "success",
        };
      if (run.conclusion !== "cancelled" || jobs.some((job) => job.conclusion === "failure")) break;
    }
  } catch {
    console.log("Previous check results unavailable. Using the whole PR.");
  }
}

// A push to master from a squash merge. GitHub forgets a run's pull request
// once it is merged, so match the PR's final head and branch instead. Only the
// newest run on that head counts, and only if it finished green. Age is no
// reason to distrust it: the tree diff covers whatever landed since, inputs are
// pinned, and anything unavailable runs everything. A stacked PR
// may report its old base. The tree diff, not the base, decides what reruns.
export function mergedChecks(env = NodeProcess.env, request = api) {
  const { MERGED_SHA: merged, GITHUB_REPOSITORY: repo, GITHUB_RUN_ATTEMPT } = env;
  if (!sha.test(merged) || GITHUB_RUN_ATTEMPT !== "1") return;
  try {
    const pulls = request("repos/" + repo + "/commits/" + merged + "/pulls").filter(
      (pr) => pr.merge_commit_sha === merged && pr.merged_at && pr.head.repo?.full_name === repo,
    );
    if (pulls.length !== 1) return;
    const [pr] = pulls;
    const [run] = newest(request(runsPath(repo, pr.head.sha)).workflow_runs).filter(
      (candidate) =>
        candidate.head_sha === pr.head.sha &&
        candidate.head_branch === pr.head.ref &&
        candidate.head_repository?.full_name === repo,
    );
    if (!run || run.status !== "completed" || run.conclusion !== "success") return;
    if (!Number.isInteger(run.run_attempt) || !Number.isInteger(run.run_number)) return;
    const checks = passedChecks(request(jobsPath(repo, run)).jobs);
    if (checks) return { ...checks, url: run.html_url, green: true, pr: pr.number };
  } catch {
    console.log("Merged PR results unavailable. Running everything.");
  }
}
