import type { System } from "@alloco/contract";
import { describe, expect, it } from "@effect/vitest";

import { at } from "../access/TestAccount.ts";
import {
  type FollowedUpdate,
  furthest,
  progressOf,
  underWay,
  UPDATE_WAIT_MS,
} from "./updateProgress.ts";

const followed: FollowedUpdate = {
  updateId: "u2",
  kind: "update",
  targetVersion: "1.1.0",
  fromVersion: "1.0.0",
};

const status = (
  stage: System.SystemUpdateStage | null,
  changes: Partial<System.SystemUpdateStatus> & { readonly updateId?: string } = {},
): System.SystemUpdateStatus => {
  const { updateId = "u2", ...rest } = changes;
  return {
    version: "1.0.0",
    supported: true,
    unsupportedReason: null,
    hostCommands: null,
    inProgress: stage === "running",
    needsRecovery: false,
    record:
      stage === null
        ? null
        : {
            updateId,
            kind: "update",
            stage,
            targetVersion: "1.1.0",
            failure: stage === "rolled_back" ? "It did not become ready." : null,
            updatedAt: at("01"),
          },
    available: null,
    ...rest,
  };
};

const probe = (read: System.SystemUpdateStatus | null, waitedMs = 1000) =>
  progressOf(followed, {
    answering: read?.version ?? null,
    status: read,
    waitedMs,
    wentDown: false,
  });

describe("following an update", () => {
  it("settles only on the update's own record", () => {
    expect(probe(status("done", { updateId: "u1" }))).toEqual({
      _tag: "Working",
      label: "Starting the updater",
      step: 1,
    });
    expect(probe(status("done"))).toEqual({ _tag: "Done", version: "1.1.0" });
    expect(probe(status("rolled_back"))).toEqual({
      _tag: "RolledBack",
      failure: "It did not become ready.",
    });
  });

  it("keeps waiting while nothing answers, until the updater would have given up", () => {
    expect(probe(null)).toEqual({ _tag: "Working", label: "Restarting Alloco", step: 2 });
    expect(probe(null, UPDATE_WAIT_MS + 1)).toEqual({ _tag: "TimedOut" });
  });

  it("takes no step back while the gateway restarts after the node", () => {
    const up = probe(status("running", { version: "1.1.0" }));
    expect(up).toMatchObject({ step: 3 });
    expect(furthest(up, probe(null))).toBe(up);
    expect(furthest(up, probe(status("done")))).toMatchObject({ _tag: "Done" });
    const back = furthest(up, probe(status("rolling_back", { inProgress: true })));
    expect(back).toMatchObject({ step: null });
  });

  it("tells the step from the status alone, and not from the update before", () => {
    const step = (read: System.SystemUpdateStatus) => underWay(read);
    expect(step(status(null, { inProgress: true }))).toMatchObject({ step: 1 });
    expect(step(status("done", { inProgress: true }))).toMatchObject({ step: null });
    expect(step(status("running"))).toMatchObject({ step: 2 });
    expect(step(status("running", { version: "1.1.0" }))).toMatchObject({ step: 3 });
  });

  it("is not done while its updater cleans up, or failed to", () => {
    expect(probe(status("done", { inProgress: true }))).toMatchObject({ step: 3 });
    expect(probe(status("done", { needsRecovery: true }))).toEqual({ _tag: "Interrupted" });
  });

  it("notices an updater that never started, and one that was interrupted", () => {
    expect(probe(status(null), 20_000)).toEqual({ _tag: "Stalled" });
    expect(probe(status("running", { needsRecovery: true }))).toEqual({ _tag: "Interrupted" });
  });
});
