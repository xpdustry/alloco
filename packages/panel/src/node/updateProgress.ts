import type { System } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { UiSchema } from "effect/ui";
import type { Html } from "effect/ui/html";

import { Callout } from "../ui/Callout.ts";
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
  /** Which of the `STEPS` it is on. Null while it goes back. */
  Working: { label: Schema.String, step: Schema.NullOr(Schema.Int) },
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
  /** Whether the node has stopped answering since. A restart keeps its version. */
  readonly wentDown: boolean;
}

/** The updater starts, then Alloco restarts, then it has to stay ready. */
const STEPS = 3;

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
  { answering, status, waitedMs, wentDown }: UpdateProbe,
): UpdateProgress => {
  const record = status?.record;
  const ours = record?.updateId === followed.updateId ? record : null;
  // A node can be accepted and its updater still fail while it cleans up.
  if (ours !== null && status?.needsRecovery === true) return UpdateProgress.Interrupted();
  if (ours?.stage === "done" && status?.inProgress === true)
    return UpdateProgress.Working({ label: "Cleaning up", step: 3 });
  if (ours?.stage === "done") return UpdateProgress.Done({ version: ours.targetVersion });
  if (ours?.stage === "rolled_back") return UpdateProgress.RolledBack({ failure: ours.failure });
  const idle = status !== null && !status.inProgress && !status.needsRecovery;
  if (ours === null && idle && waitedMs > STALL_MS) return UpdateProgress.Stalled();
  if (waitedMs > UPDATE_WAIT_MS) return UpdateProgress.TimedOut();
  if (ours?.stage === "rolling_back")
    return UpdateProgress.Working({ label: STAGES[followed.kind].rolling_back, step: null });
  if (answering === null) return UpdateProgress.Working({ label: "Restarting Alloco", step: 2 });
  const swapped = answering === followed.targetVersion && answering !== followed.fromVersion;
  if (swapped || (followed.kind === "restart" && wentDown))
    return UpdateProgress.Working({
      label: `Alloco ${answering} is up; checking it stays ready`,
      step: 3,
    });
  return ours === null
    ? UpdateProgress.Working({ label: "Starting the updater", step: 1 })
    : UpdateProgress.Working({ label: STAGES[followed.kind][ours.stage], step: 2 });
};

/** The gateway may restart after the node does, which takes no step back. */
export const furthest = (before: UpdateProgress | null, now: UpdateProgress) =>
  before?._tag === "Working" &&
  now._tag === "Working" &&
  before.step !== null &&
  now.step !== null &&
  before.step > now.step
    ? before
    : now;

/** The update that a page did not start itself, once its record says which it is. */
export const observed = ({ record, inProgress }: UpdateStatus): FollowedUpdate | null => {
  if (!inProgress || record === null) return null;
  const { updateId, kind, stage, targetVersion } = record;
  if (stage === "done" || stage === "rolled_back") return null;
  return { updateId, kind, targetVersion, fromVersion: kind === "restart" ? targetVersion : "" };
};

/** What a page that did not start the update can tell from the node's own status. */
export const underWay = (status: UpdateStatus) => {
  const followed = observed(status);
  if (followed !== null)
    return progressOf(followed, {
      answering: status.version,
      status,
      waitedMs: 0,
      wentDown: false,
    });
  return status.record === null
    ? UpdateProgress.Working({ label: "Starting the updater", step: 1 })
    : // The last record is of an update that cleans up, or of the one before.
      UpdateProgress.Working({ label: "The updater is at work", step: null });
};

export const WorkingNotice = <M>(
  h: Html.H<M>,
  { label, step }: Extract<UpdateProgress, { readonly _tag: "Working" }>,
) =>
  Callout(h, {
    tone: "info",
    title: `${label}…`,
    busy: true,
    children: [
      step === null
        ? null
        : h.div
            .class("my-2 flex gap-1")
            .attrs({
              role: "progressbar",
              "aria-label": "Update progress",
              "aria-valuemin": "0",
              "aria-valuemax": `${STEPS}`,
              "aria-valuenow": `${step}`,
              "aria-valuetext": `Step ${step} of ${STEPS}`,
            })
            .children(
              Array.from({ length: STEPS }, (_, at) =>
                h.span
                  .key(`${at}`)
                  .class(
                    "h-1.5 flex-1 rounded-full transition-colors duration-300 motion-reduce:transition-none",
                    at < step ? "bg-info" : "bg-info/20",
                  ),
              ),
            ),
      step === null
        ? "The panel reconnects by itself."
        : `Step ${step} of ${STEPS}. The panel reconnects by itself.`,
    ],
  });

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
