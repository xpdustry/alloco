import type { System } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { UiSchema } from "effect/ui";

type UpdateStatus = System.SystemUpdateStatus;
type Stage = NonNullable<UpdateStatus["record"]>["stage"];

export const FollowedUpdate = Schema.Struct({
  updateId: Schema.String,
  kind: Schema.Literals(["update", "restart"]),
  targetVersion: Schema.String,
  fromVersion: Schema.String,
});
export type FollowedUpdate = typeof FollowedUpdate.Type;

export const UpdateProgress = UiSchema.TaggedEnum({
  Working: { label: Schema.String },
  Done: { version: Schema.String },
  RolledBack: { failure: Schema.NullOr(Schema.String) },
  Interrupted: {},
  Stalled: {},
  TimedOut: {},
});
export type UpdateProgress = typeof UpdateProgress.Type;

export interface UpdateProbe {
  readonly answering: string | null;
  readonly status: UpdateStatus | null;
  readonly waitedMs: number;
}

export const UPDATE_WAIT_MS = 3 * 60_000;

const STALL_MS = 15_000;

const STAGES: Readonly<Record<FollowedUpdate["kind"], Readonly<Record<Stage, string>>>> = {
  update: {
    running: "Swapping in the new release",
    rolling_back: "The new release failed; rolling back",
    awaiting_previous: "Bringing the previous release back",
    done: "Updated",
    rolled_back: "Rolled back",
  },
  restart: {
    running: "Restarting alloco and checking it stays ready",
    rolling_back: "The restarted node failed; rolling back",
    awaiting_previous: "Bringing alloco back as it ran before",
    done: "Restarted",
    rolled_back: "Rolled back",
  },
};

export const progressOf = (
  followed: FollowedUpdate,
  { answering, status, waitedMs }: UpdateProbe,
): UpdateProgress => {
  const record = status?.record;
  const ours = record?.updateId === followed.updateId ? record : null;
  if (ours?.stage === "done") return UpdateProgress.Done({ version: ours.targetVersion });
  if (ours?.stage === "rolled_back") return UpdateProgress.RolledBack({ failure: ours.failure });
  if (waitedMs > UPDATE_WAIT_MS) return UpdateProgress.TimedOut();
  if (answering === null) return UpdateProgress.Working({ label: "Restarting alloco" });
  if (ours !== null && status?.needsRecovery === true) return UpdateProgress.Interrupted();
  if (answering === followed.targetVersion && answering !== followed.fromVersion)
    return UpdateProgress.Working({
      label: `alloco ${answering} is up; checking it stays ready`,
    });
  if (ours !== null) return UpdateProgress.Working({ label: STAGES[followed.kind][ours.stage] });
  const idle = status !== null && !status.inProgress && !status.needsRecovery;
  return idle && waitedMs > STALL_MS
    ? UpdateProgress.Stalled()
    : UpdateProgress.Working({ label: "Starting the updater" });
};

export const isSettled = (progress: UpdateProgress | null) =>
  progress !== null && progress._tag !== "Working";

export const lostTrack = (
  followed: FollowedUpdate | null,
  progress: UpdateProgress | null,
  status: UpdateStatus | null,
) => {
  if (followed === null || progress?._tag !== "TimedOut" || status?.needsRecovery === true)
    return false;
  const record = status?.record;
  return (
    record?.updateId !== followed.updateId ||
    (record.stage !== "done" && record.stage !== "rolled_back")
  );
};

export const showsFollowed = (
  followed: FollowedUpdate,
  progress: UpdateProgress | null,
  status: UpdateStatus,
) => {
  if (progress === null || progress._tag === "Working") return true;
  if (progress._tag === "Stalled") return !status.inProgress && !status.needsRecovery;
  if (lostTrack(followed, progress, status)) return true;
  return (
    status.record?.updateId === followed.updateId &&
    (progress._tag === "Done" || progress._tag === "RolledBack")
  );
};

export const offeredRelease = (status: UpdateStatus) => {
  const { supported, inProgress, needsRecovery, available } = status;
  return supported && !inProgress && !needsRecovery && available?.upToDate === false
    ? available
    : null;
};
