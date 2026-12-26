import { assert, describe, it } from "@effect/vitest";

import { failureNotice } from "./notices.ts";
import { problemOf, problemUnder, sentenceOf } from "./problem.ts";

const wire = (type: string, fields: object) => ({
  type: `https://alloco.dev/problems/${type}`,
  title: "Title from the node",
  status: 409,
  ...fields,
});

describe("problemOf", () => {
  it("words a code and keeps what the node says", () => {
    const problem = problemOf(
      wire("conflict", { code: "stale_revision", detail: "Domain changed" }),
    );
    assert.strictEqual(
      sentenceOf(problem),
      "This resource changed since you loaded it. Reload and try again. Domain changed",
    );
  });

  it("leaves out what the node says about a half restored volume, which names IDs", () => {
    const problem = problemOf(
      wire("conflict", { code: "volume_incomplete", detail: "Volume vol_3rjwbb may have" }),
    );
    assert.strictEqual(
      sentenceOf(problem),
      "A restore of a volume stopped halfway. Open Volumes to finish it first.",
    );
  });

  it("gives the figures of a shortfall", () => {
    const capacity = [
      { resource: "memory", requested: 2 ** 31, available: 2 ** 30, limit: 2 ** 32 },
    ];
    assert.deepStrictEqual(
      problemOf(wire("conflict", { code: "budget_exceeded", detail: "over", capacity })).points,
      ["Memory: requires 2 GiB, with 1 GiB of 4 GiB available."],
    );
  });

  it("names the missing rights, or the reason that no right would lift", () => {
    const missing = [{ kind: "permission", permission: "node.settings", scope: "node" }];
    const refused = (title: string, fields: object) => {
      const problem = problemOf(wire("forbidden", { status: 403, ...fields }));
      const shown = problemUnder(title, problem);
      return [shown.title, shown.detail];
    };
    assert.deepStrictEqual(refused("Could not load the volumes", { missing }), [
      "You may not see the volumes",
      "Ask an admin for “Manage node settings, alerts, updates and backups” on the node.",
    ]);
    const detail = "This organisation only runs recipes.";
    assert.deepStrictEqual(refused("Could not create the server", { missing: [], detail }), [
      "You may not create the server",
      detail,
    ]);
    const proxy = problemOf({ title: "Access denied", status: 403 });
    assert.strictEqual(
      problemUnder("Could not load the volumes", proxy).title,
      "Could not load the volumes",
    );
  });

  it("says the engine is recording its volumes again", () => {
    const { title, points } = problemOf(
      wire("unavailable", { status: 503, service: "engine", detail: "from the node" }),
    );
    assert.deepStrictEqual(
      [title, points],
      [
        "The engine is back, and Alloco is recording its volumes again.",
        ["Try again in a moment."],
      ],
    );
  });

  it("says what to do about a failed disk, and not to try again", () => {
    const problem = problemOf(
      wire("unavailable", { status: 503, service: "disk", detail: "from the node" }),
    );
    assert.isNull(problem.detail, "said once");
    assert.strictEqual(
      sentenceOf(problem),
      "Alloco cannot read its data disk. Check the disk, then reboot the host.",
    );
  });

  it("names a problem of the whole node first in a toast", () => {
    const { toast } = failureNotice(
      "Could not save paper",
      problemOf(wire("unavailable", { status: 503, service: "disk" })),
    );
    assert.strictEqual(toast.title, "Alloco cannot read its data disk");
    assert.strictEqual(
      toast.description,
      "Could not save paper. Check the disk, then reboot the host.",
    );
  });

  it("says how to finish an update that does not end by itself", () => {
    const problem = problemOf(wire("unavailable", { status: 503, service: "node" }));
    assert.strictEqual(
      sentenceOf(problem),
      "Alloco is finishing a restart or update. Try again in a moment. If it does not finish, open System in the settings.",
    );
  });

  it("rounds a sign-in delay up to whole minutes", () => {
    assert.deepStrictEqual(problemOf(wire("too-many-requests", { retryAfterSeconds: 90 })).points, [
      "Wait 2 minutes before trying again.",
    ]);
  });

  it("names each rejected field", () => {
    const errors = [
      { path: ["payload", "budget", "cpuMillis"], message: "Expected a positive number" },
      { path: [], message: "Missing body" },
    ];
    const { title, points } = problemOf({
      type: "about:blank",
      title: "Bad Request",
      status: 400,
      errors,
    });
    assert.strictEqual(title, "Bad Request");
    assert.deepStrictEqual(points, [
      "budget.cpuMillis: Expected a positive number",
      "Missing body",
    ]);
  });

  it("keeps the words of a problem that the contract does not declare", () => {
    const { title, detail } = problemOf(wire("origin", { detail: "bad origin" }));
    assert.deepStrictEqual([title, detail], ["Title from the node", "bad origin"]);
  });
});
