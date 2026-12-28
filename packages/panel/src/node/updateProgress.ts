import type { System } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { UiSchema } from "effect/ui";
import type { Html } from "effect/ui/html";

import { CopyValue } from "../ui/CopyValue.ts";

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
    done: "Updated",
    rolled_back: "Rolled back",
  },
  restart: {
    running: "Restarting Alloco and checking it stays ready",
    rolling_back: "The restarted node failed; rolling back",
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
  if (ours !== null && status?.needsRecovery === true) return UpdateProgress.Interrupted();
  const idle = status !== null && !status.inProgress && !status.needsRecovery;
  if (ours === null && idle && waitedMs > STALL_MS) return UpdateProgress.Stalled();
  if (waitedMs > UPDATE_WAIT_MS) return UpdateProgress.TimedOut();
  if (answering === null) return UpdateProgress.Working({ label: "Restarting Alloco" });
  if (answering === followed.targetVersion && answering !== followed.fromVersion)
    return UpdateProgress.Working({
      label: `Alloco ${answering} is up; checking it stays ready`,
    });
  return UpdateProgress.Working({
    label: ours === null ? "Starting the updater" : STAGES[followed.kind][ours.stage],
  });
};

/** Nothing comes after these. A later read can still replace any other progress. */
export const isEnded = (progress: UpdateProgress | null) =>
  progress?._tag === "Done" || progress?._tag === "RolledBack";

/** Whether the updater may still be at work. */
export const isUnderWay = (progress: UpdateProgress | null) =>
  progress === null || progress._tag === "Working" || progress._tag === "TimedOut";

/** A command for the node's host, after `why`. Nothing while the node has not said which it is. */
export const hostCommand = <M>(h: Html.H<M>, why: string, text: string | undefined, what: string) =>
  text === undefined
    ? []
    : [h.p(why), CopyValue(h, { key: text, props: { text, what, long: "wrap" } })];

export const offeredRelease = (status: UpdateStatus) => {
  const { supported, inProgress, needsRecovery, available } = status;
  return supported && !inProgress && !needsRecovery && available?.upToDate === false
    ? available
    : null;
};
