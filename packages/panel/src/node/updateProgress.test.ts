import type { System } from "@alloco/contract";
import { describe, expect, it } from "@effect/vitest";

import { at } from "../account/shared/TestAccount.ts";
import {
  type FollowedUpdate,
  offeredRelease,
  progressOf,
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
  progressOf(followed, { answering: read?.version ?? null, status: read, waitedMs });

describe("following an update", () => {
  it("settles only on the update's own record", () => {
    expect(probe(status("done", { updateId: "u1" }))).toEqual({
      _tag: "Working",
      label: "Starting the updater",
    });
    expect(probe(status("done"))).toEqual({ _tag: "Done", version: "1.1.0" });
    expect(probe(status("rolled_back"))).toEqual({
      _tag: "RolledBack",
      failure: "It did not become ready.",
    });
  });

  it("keeps waiting while nothing answers, until the updater would have given up", () => {
    expect(probe(null)).toEqual({ _tag: "Working", label: "Restarting Alloco" });
    expect(probe(null, UPDATE_WAIT_MS + 1)).toEqual({ _tag: "TimedOut" });
  });

  it("notices an updater that never started, and one that was interrupted", () => {
    expect(probe(status(null), 20_000)).toEqual({ _tag: "Stalled" });
    expect(probe(status("running", { needsRecovery: true }))).toEqual({ _tag: "Interrupted" });
  });
});

it("offers no button for a release that only the host can install", () => {
  const available = {
    version: "1.1.0",
    allocoImage: "alloco@sha256:1",
    gatewayImage: null,
    builderImage: null,
    checkedAt: at("01"),
    upToDate: false,
    hostCommand: null,
  };
  expect(offeredRelease(status(null, { available }))).toBe(available);
  const onHost = { ...available, hostCommand: "alloco update run" };
  expect(offeredRelease(status(null, { available: onHost }))).toBeNull();
});
