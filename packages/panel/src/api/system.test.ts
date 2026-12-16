import { describe, expect, it } from "vitest";

import type { Schemas } from "./client.ts";
import { progressOf, type StartedUpdate, UPDATE_WAIT_MS } from "./system.ts";

const STARTED: StartedUpdate = {
  updateId: "u1",
  targetVersion: "1.1.0",
  fromVersion: "1.0.0",
  at: 1_000_000,
};

const record = (
  stage: Schemas["SystemUpdateStage"],
  updateId = "u1",
): Schemas["SystemUpdateRecord"] => ({
  updateId,
  kind: "update",
  stage,
  targetVersion: "1.1.0",
  failure: stage === "rolled_back" ? "1.1.0 failed to start: it never answered" : null,
  updatedAt: "2026-12-07T12:00:00.000Z",
});

const status = (
  last: Schemas["SystemUpdateRecord"] | null,
  inProgress = last !== null && last.stage !== "done" && last.stage !== "rolled_back",
  needsRecovery = false,
): Schemas["SystemUpdateStatus"] => ({
  version: "1.0.0",
  supported: true,
  unsupportedReason: null,
  inProgress,
  needsRecovery,
  record: last,
  available: null,
});

const after = (seconds: number) => STARTED.at + seconds * 1000;

describe("progressOf", () => {
  it("settles only on this update's own final record", () => {
    expect(
      progressOf(STARTED, { answering: "1.1.0", status: status(record("done")), at: after(30) }),
    ).toEqual({ kind: "done", version: "1.1.0" });
    expect(
      progressOf(STARTED, {
        answering: "1.0.0",
        status: status(record("rolled_back")),
        at: after(60),
      }),
    ).toEqual({ kind: "rolled_back", failure: "1.1.0 failed to start: it never answered" });
    // An earlier update's outcome says nothing about this one.
    expect(
      progressOf(STARTED, {
        answering: "1.0.0",
        status: status(record("done", "u0"), true),
        at: after(4),
      }).kind,
    ).toBe("working");
  });

  it("keeps working while the node restarts, and while the new release settles", () => {
    expect(progressOf(STARTED, { answering: null, status: null, at: after(20) })).toEqual({
      kind: "working",
      label: "Restarting alloco",
    });
    expect(
      progressOf(STARTED, { answering: "1.1.0", status: status(record("running")), at: after(25) }),
    ).toEqual({ kind: "working", label: "alloco 1.1.0 is up; checking it stays ready" });
    expect(
      progressOf(STARTED, {
        answering: "1.0.0",
        status: status(record("rolling_back")),
        at: after(70),
      }),
    ).toEqual({ kind: "working", label: "The new release failed; rolling back" });
  });

  it("says the updater stopped when nothing runs and no record came", () => {
    const idle = { answering: "1.0.0", status: status(null, false) };
    expect(progressOf(STARTED, { ...idle, at: after(5) }).kind).toBe("working");
    expect(progressOf(STARTED, { ...idle, at: after(20) })).toEqual({ kind: "stalled" });
  });

  it("reports interrupted immediately when the node says an unsettled update needs recovery", () => {
    expect(
      progressOf(STARTED, {
        answering: "1.1.0",
        status: status(record("running"), false, true),
        at: after(10),
      }),
    ).toEqual({ kind: "interrupted" });
  });

  it("gives up after the updater's own budget", () => {
    expect(
      progressOf(STARTED, { answering: null, status: null, at: STARTED.at + UPDATE_WAIT_MS + 1 }),
    ).toEqual({ kind: "timed_out" });
  });
});
