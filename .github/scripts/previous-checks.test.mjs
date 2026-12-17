import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import { mergedChecks, passedChecks, previousChecks } from "./previous-checks.mjs";

const before = "a".repeat(40);
const env = {
  PR_BEFORE: before,
  PR_NUMBER: "7",
  GITHUB_REPOSITORY: "example/repo",
  GITHUB_RUN_ATTEMPT: "1",
};
const run = {
  id: 123,
  run_number: 10,
  run_attempt: 1,
  head_sha: before,
  status: "completed",
  conclusion: "success",
  head_repository: { full_name: env.GITHUB_REPOSITORY },
  pull_requests: [{ number: 7 }],
  created_at: new Date().toISOString(),
};
const step = { name: "Full suite at " + before, conclusion: "success" };
const success = { name: "Deep tests", conclusion: "success", steps: [step] };
const api =
  (candidate, jobs = [success]) =>
  (path) =>
    path.includes("/workflows/") ? { workflow_runs: [candidate] } : { jobs };

await NodeTest.test("only successful jobs with a matching full-suite step count", () => {
  const result = previousChecks(
    env,
    api(run, [
      success,
      { ...success, name: "failed", conclusion: "failure" },
      { ...success, name: "cancelled", conclusion: "cancelled" },
      { ...success, name: "skipped", steps: [{ ...step, conclusion: "skipped" }] },
      { ...success, name: "other tree", steps: [{ ...step, name: "Full suite at abc" }] },
      { ...success, name: "partial", steps: [] },
    ]),
  );
  NodeAssert.deepEqual([...result.passed], ["Deep tests"]);
});

await NodeTest.test("unavailable, fork and unrelated results cannot narrow the plan", () => {
  NodeAssert.ok(previousChecks(env, api({ ...run, created_at: "2001-01-01" })));
  for (const changes of [
    { status: "queued" },
    { head_sha: "b".repeat(40) },
    { head_repository: { full_name: "fork/repo" } },
    { pull_requests: [{ number: 8 }] },
  ])
    NodeAssert.equal(previousChecks(env, api({ ...run, ...changes })), undefined);
  for (const overrides of [{ PR_BEFORE: "" }, { GITHUB_RUN_ATTEMPT: "2" }])
    NodeAssert.equal(previousChecks({ ...env, ...overrides }, api(run)), undefined);
  NodeAssert.equal(
    previousChecks(env, () => {
      throw new Error("offline");
    }),
    undefined,
  );
});

await NodeTest.test("only a completed green workflow can reduce a follow-up to formatting", () => {
  NodeAssert.equal(previousChecks(env, api(run)).green, true);
  for (const conclusion of ["failure", "cancelled", null])
    NodeAssert.equal(previousChecks(env, api({ ...run, conclusion })).green, false);
});

await NodeTest.test("a fast push can reuse jobs that finished before cancellation", () => {
  const running = { ...run, status: "in_progress" };
  const result = previousChecks(
    env,
    api(running, [success, { ...success, name: "Labs (1/5)", conclusion: null }]),
  );
  NodeAssert.equal(result.green, false);
  NodeAssert.deepEqual([...result.passed], ["Deep tests"]);
});

await NodeTest.test(
  "one empty cancellation cannot hide a prior full run or erase a failure",
  () => {
    const recent = { ...run, id: 124, conclusion: "cancelled" };
    const request = (jobs) => (path) => {
      if (path.includes("/workflows/")) return { workflow_runs: [recent, run] };
      return { jobs: path.includes("/124/") ? jobs : [success] };
    };
    NodeAssert.deepEqual([...previousChecks(env, request([])).passed], ["Deep tests"]);
    NodeAssert.equal(
      previousChecks(env, request([{ ...success, conclusion: "failure" }])),
      undefined,
    );
  },
);

await NodeTest.test("a run's full suites must all name the same checked-out commit", () => {
  const other = { ...step, name: "Full suite at " + "c".repeat(40) };
  NodeAssert.equal(
    passedChecks([success, { ...success, name: "Labs (1/5)", steps: [other] }]),
    undefined,
  );
  NodeAssert.equal(
    passedChecks([{ ...success, steps: [{ ...step, name: "Full suite at " }] }]),
    undefined,
  );
  NodeAssert.deepEqual(passedChecks([success]), { before, passed: new Set(["Deep tests"]) });
});

const merged = "d".repeat(40);
const head = "e".repeat(40);
const mergeEnv = { MERGED_SHA: merged, GITHUB_REPOSITORY: "example/repo", GITHUB_RUN_ATTEMPT: "1" };
const pr = {
  number: 7,
  merge_commit_sha: merged,
  merged_at: new Date().toISOString(),
  head: { sha: head, ref: "feature", repo: { full_name: "example/repo" } },
};
const prRun = { ...run, head_sha: head, head_branch: "feature", pull_requests: [] };
const mergeApi =
  ({ pulls = [pr], runs = [prRun], jobs = [success] } = {}) =>
  (path) => {
    if (path.endsWith("/commits/" + merged + "/pulls")) return pulls;
    if (path.includes("/workflows/ci.yaml/runs?event=pull_request&head_sha=" + head))
      return { workflow_runs: runs };
    if (path.includes("/attempts/")) return { jobs };
    throw new Error("unexpected " + path);
  };

await NodeTest.test("a squash merge finds the tested merge of its PR's final green run", () => {
  // A PR merged days after its run is just as covered: the tree diff decides.
  const old = mergeApi({ runs: [{ ...prRun, created_at: "2001-01-01" }] });
  NodeAssert.equal(mergedChecks(mergeEnv, old).before, before);
  NodeAssert.deepEqual(mergedChecks(mergeEnv, mergeApi()), {
    before,
    passed: new Set(["Deep tests"]),
    url: undefined,
    green: true,
    pr: 7,
  });
});

await NodeTest.test(
  "anything but a green same-repo newest run on the merged head runs everything",
  () => {
    const cases = [
      { pulls: [] },
      { pulls: [pr, { ...pr, number: 8 }] },
      { pulls: [{ ...pr, merge_commit_sha: head }] },
      { pulls: [{ ...pr, merged_at: null }] },
      { pulls: [{ ...pr, head: { ...pr.head, repo: { full_name: "fork/repo" } } }] },
      { runs: [] },
      { runs: [{ ...prRun, conclusion: "failure" }] },
      { runs: [{ ...prRun, conclusion: "cancelled" }] },
      { runs: [{ ...prRun, status: "in_progress", conclusion: null }] },
      { runs: [{ ...prRun, head_branch: "other" }] },
      { runs: [{ ...prRun, head_repository: { full_name: "fork/repo" } }] },
      // The newest run decides, even when an older one was green.
      {
        runs: [
          prRun,
          // Created in the same second. Only the run number orders them.
          { ...prRun, id: 124, run_number: 11, conclusion: "failure" },
        ],
      },
      { jobs: [] },
      { jobs: [{ ...success, steps: [{ ...step, conclusion: "skipped" }] }] },
    ];
    for (const scenario of cases)
      NodeAssert.equal(
        mergedChecks(mergeEnv, mergeApi(scenario)),
        undefined,
        JSON.stringify(scenario),
      );
    for (const overrides of [
      { MERGED_SHA: "" },
      { MERGED_SHA: "HEAD" },
      { GITHUB_RUN_ATTEMPT: "2" },
    ])
      NodeAssert.equal(mergedChecks({ ...mergeEnv, ...overrides }, mergeApi()), undefined);
    NodeAssert.equal(
      mergedChecks(mergeEnv, () => {
        throw new Error("offline");
      }),
      undefined,
    );
  },
);

await NodeTest.test("the jobs come from the attempt whose verdict was read", () => {
  const rerun = { ...prRun, run_attempt: 2 };
  const failedRoot = { name: "Root", conclusion: "failure", steps: [] };
  const request = (path) => {
    if (path.endsWith("/pulls")) return [pr];
    if (path.includes("/workflows/")) return { workflow_runs: [rerun] };
    // The latest jobs would mix in a later attempt's failure.
    if (path.endsWith("/runs/123/attempts/2/jobs?per_page=100")) return { jobs: [success] };
    throw new Error("unpinned " + path);
  };
  NodeAssert.equal(mergedChecks(mergeEnv, request).before, before);
  NodeAssert.equal(passedChecks([success, failedRoot]).passed.has("Root"), false);
  NodeAssert.equal(
    mergedChecks(mergeEnv, mergeApi({ runs: [{ ...prRun, run_attempt: undefined }] })),
    undefined,
  );
});
