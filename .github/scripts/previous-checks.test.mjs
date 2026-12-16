import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import { previousChecks } from "./previous-checks.mjs";

const before = "a".repeat(40);
const env = {
  PR_BEFORE: before,
  PR_NUMBER: "7",
  GITHUB_REPOSITORY: "example/repo",
  GITHUB_RUN_ATTEMPT: "1",
};
const run = {
  id: 123,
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

await NodeTest.test("unavailable, stale, fork and unrelated results cannot narrow the plan", () => {
  for (const changes of [
    { status: "queued" },
    { head_sha: "b".repeat(40) },
    { created_at: "2001-01-01" },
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
