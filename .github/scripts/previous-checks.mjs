import * as NodeChildProcess from "node:child_process";
import * as NodeProcess from "node:process";

// Only a successful, *complete* suite on the previous PR head can serve as a
// baseline. Targeted runs never extend their own lifetime. Read GitHub's job
// records, not a result file or cache written by the tests.
function passedChecks(jobs, before) {
  const passed = new Set();
  for (const job of jobs) {
    if (job.conclusion !== "success") continue;
    if (
      job.steps.some(
        (step) => step.name === "Full suite at " + before && step.conclusion === "success",
      )
    )
      passed.add(job.name);
  }
  return passed;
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

export function previousChecks(env = NodeProcess.env, request = api) {
  const { PR_BEFORE: before, PR_NUMBER, GITHUB_REPOSITORY: repo, GITHUB_RUN_ATTEMPT } = env;
  if (!/^[\da-f]{40}$/u.test(before) || GITHUB_RUN_ATTEMPT !== "1") return;
  try {
    const prefix = "repos/" + repo + "/actions/";
    const runs = request(prefix + "workflows/ci.yaml/runs?event=pull_request&head_sha=" + before);
    const candidates = runs.workflow_runs.filter(
      (candidate) =>
        candidate.head_sha === before &&
        candidate.head_repository?.full_name === repo &&
        candidate.pull_requests.some((pr) => String(pr.number) === PR_NUMBER) &&
        ["completed", "in_progress"].includes(candidate.status) &&
        Date.now() - Date.parse(candidate.created_at) < 24 * 3600_000,
    );
    // A follow-up can arrive before the cancellation gates finish. Read only
    // finished jobs, never combine two attempts, and look past one empty cancellation.
    for (const run of candidates.slice(0, 2)) {
      const { jobs } = request(prefix + "runs/" + run.id + "/jobs?per_page=100");
      const passed = passedChecks(jobs, before);
      if (passed.size)
        return {
          before,
          passed,
          url: run.html_url,
          green: run.status === "completed" && run.conclusion === "success",
        };
      if (run.conclusion !== "cancelled" || jobs.some((job) => job.conclusion === "failure")) break;
    }
  } catch {
    console.log("Previous check results unavailable. Using the whole PR.");
  }
}
