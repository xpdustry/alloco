import { type Access, System } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { GetSystemUpdate } from "../access/accountOrgNodeApi.ts";
import { gateOf } from "../api/accessGates.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { CheckAccess } from "../api/sharedQueries.ts";
import { Badge } from "../ui/Badge.ts";
import { Callout, ProblemBanner } from "../ui/Callout.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.ts";
import { ValueRow, WideRow } from "../ui/FormRows.ts";
import { GatedButton } from "../ui/GatedButton.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { ReadState } from "../ui/ReadState.ts";
import { RelativeTime } from "../ui/RelativeTime.ts";
import { TitledGroup } from "../ui/TitledGroup.ts";
import { FollowSystemUpdate, RefreshAfterUpdate } from "./followSystemUpdate.ts";
import { CheckSystemUpdate, StartSystemUpdate } from "./nodeCommands.ts";
import { hostCommand } from "./updateProgress.ts";
import {
  FollowedUpdate,
  isEnded,
  isUnderWay,
  offeredRelease,
  observed,
  underWay,
  UpdateProgress,
  WorkingNotice,
} from "./updateProgress.ts";

type Status = System.SystemUpdateStatus;

const SystemUpdatesMessage = UiSchema.TaggedEnum({
  ClickedCheck: {},
  SucceededCheck: {},
  FailedCheck: { problem: Problem },
  ClickedUpdate: { release: System.SystemRelease },
  ConfirmedUpdate: {},
  StartedUpdate: { followed: FollowedUpdate },
  FailedUpdate: { problem: Problem },
  ClosedDialog: {},
  SettledUpdate: {},
});
const Message = SystemUpdatesMessage;
type Message = typeof Message.Type;

const UPDATE: Access.Check = { action: "system.update", targets: {} };

const STAGES = {
  running: { label: { update: "Updating", restart: "Restarting" }, variant: "info" },
  rolling_back: { label: { update: "Rolling back", restart: "Rolling back" }, variant: "warning" },
  done: { label: { update: "Updated", restart: "Restarted" }, variant: "success" },
  rolled_back: {
    label: { update: "Rolled back", restart: "Restart rolled back" },
    variant: "destructive",
  },
} as const;

const kindOf = (record: Status["record"]) => (record?.kind === "restart" ? "restart" : "update");

const ReleaseFacts = (
  h: Html.H<Message>,
  version: string,
  { variant, label }: Pick<Parameters<typeof Badge>[1], "variant"> & { readonly label: string },
) => [Badge(h, { variant }).children(label), h.span.class("font-mono text-xs").children(version)];

const none = (h: Html.H<Message>, words: string) => [
  h.span.class("text-sm text-muted-foreground").children(words),
];

const LatestRelease = (h: Html.H<Message>, { available }: Status) => {
  if (available === null) return none(h, "Not checked yet");
  return ReleaseFacts(
    h,
    available.version,
    available.upToDate
      ? { variant: "secondary", label: "Up to date" }
      : { variant: "info", label: "Available" },
  );
};

const LastUpdate = (h: Html.H<Message>, { record, needsRecovery, inProgress }: Status) => {
  if (record === null) return none(h, "None yet");
  // A node can be accepted while its updater still cleans up.
  const isFinishing = inProgress && record.stage === "done";
  const { label, variant } = STAGES[isFinishing ? "running" : record.stage];
  return ReleaseFacts(
    h,
    record.targetVersion,
    needsRecovery
      ? { variant: "warning", label: "Interrupted" }
      : { variant, label: label[kindOf(record)] },
  );
};

const Recovery = (h: Html.H<Message>, { record, hostCommands }: Status) => {
  const kind = kindOf(record);
  return Callout(h, {
    tone: "warning",
    title: `The ${kind} was interrupted`,
    children: [
      ...hostCommand(
        h,
        "Alloco takes no changes until you run this as root on the host.",
        hostCommands?.resume,
        "Resume command",
      ),
    ],
  });
};

const Followed = (h: Html.H<Message>, progress: UpdateProgress, status: Status) => {
  switch (progress._tag) {
    case "Working":
      return WorkingNotice(h, progress);
    case "Done":
      return Callout(h, { tone: "success", title: `Updated to ${progress.version}.` });
    case "RolledBack":
      return Callout(h, {
        tone: "danger",
        raised: true,
        title: "The update rolled back",
        children: [
          h.p("The previous release is running again."),
          progress.failure === null ? null : h.p(progress.failure),
        ],
      });
    case "Interrupted":
      return Recovery(h, status);
    case "Stalled":
      return Callout(h, {
        tone: "danger",
        raised: true,
        title: "The updater stopped before it began",
        children: [
          ...hostCommand(
            h,
            "Read why in its log, as root on the host.",
            status.hostCommands?.updaterLog,
            "Updater log command",
          ),
        ],
      });
    case "TimedOut":
      return Callout(h, {
        tone: "warning",
        title: "The update has taken more than 3 minutes",
        children: [
          ...hostCommand(
            h,
            "Read the updater's log, as root on the host.",
            status.hostCommands?.updaterLog,
            "Updater log command",
          ),
          ...hostCommand(
            h,
            "If the updater stopped before finishing, resume it.",
            status.hostCommands?.resume,
            "Resume command",
          ),
        ],
      });
  }
};

const LastOutcome = (h: Html.H<Message>, status: Status, seen: UpdateProgress | null) => {
  const { needsRecovery, inProgress, record } = status;
  if (needsRecovery) return Recovery(h, status);
  if (inProgress) return Followed(h, seen?._tag === "Working" ? seen : underWay(status), status);
  if (record?.stage !== "rolled_back" || record.failure === null) return null;
  const restart = kindOf(record) === "restart";
  return Callout(h, {
    tone: "danger",
    title: restart ? "The restart rolled back" : "The update rolled back",
    children: [
      h.p(
        restart
          ? "The restarted node did not stay ready, so Alloco runs as it did before."
          : "The previous release is running again.",
      ),
      h.p(record.failure),
    ],
  });
};

export const SystemUpdatesSection = Html.component({
  name: "SystemUpdatesSection",
  model: Schema.Struct({
    checking: Schema.Boolean,
    checkProblem: Schema.NullOr(Problem),
    release: Schema.NullOr(System.SystemRelease),
    confirming: Schema.Boolean,
    starting: Schema.Boolean,
    followed: Schema.NullOr(FollowedUpdate),
    problem: Schema.NullOr(Problem),
  }),
  message: Message,
  queries: {
    gates: { query: CheckAccess, args: () => ({ checks: [UPDATE] }) },
    update: { query: GetSystemUpdate, args: () => ({}) },
    progress: {
      query: FollowSystemUpdate,
      // A restart is followed from the settings too, and both must tell the same step.
      args: ({ model, queries }) => {
        const status = retainedQueryValue(queries.update);
        return model.followed ?? (status === null ? null : observed(status)) ?? undefined;
      },
      onChange: (result) =>
        isEnded(retainedQueryValue(result)) ? Message.SettledUpdate() : undefined,
    },
  },
}).make({
  init: () => ({
    checking: false,
    checkProblem: null,
    release: null,
    confirming: false,
    starting: false,
    followed: null,
    problem: null,
  }),
  update: {
    ClickedCheck: ($) =>
      $.model.checking
        ? $.model
        : $.evolve({ checking: true, checkProblem: null }).run(
            CheckSystemUpdate.make({}).pipe(
              Command.match({
                onSuccess: () => Message.SucceededCheck(),
                onFailure: (error) => Message.FailedCheck({ problem: problemOf(error) }),
              }),
            ),
          ),
    SucceededCheck: ($) => $.evolve({ checking: false }),
    FailedCheck: ($, { problem }) => $.evolve({ checking: false, checkProblem: problem }),
    ClickedUpdate: ($, { release }) => $.evolve({ release, confirming: true, problem: null }),
    ConfirmedUpdate: ($) => {
      const { release, starting } = $.model;
      const fromVersion = retainedQueryValue($.queries.update)?.version;
      if (release === null || starting || fromVersion === undefined) return $.model;
      return $.evolve({ starting: true, problem: null }).run(
        StartSystemUpdate.make({ payload: { allocoImage: release.allocoImage } }).pipe(
          Command.match({
            onSuccess: ({ updateId, targetVersion }) =>
              Message.StartedUpdate({
                followed: { updateId, kind: "update", targetVersion, fromVersion },
              }),
            onFailure: (error) => Message.FailedUpdate({ problem: problemOf(error) }),
          }),
        ),
      );
    },
    StartedUpdate: ($, { followed }) => $.evolve({ confirming: false, starting: false, followed }),
    FailedUpdate: ($, { problem }) => $.evolve({ starting: false, problem }),
    ClosedDialog: ($) => $.evolve({ confirming: false, problem: null }),
    SettledUpdate: ($) => $.run(RefreshAfterUpdate.make().pipe(Command.asNoop)),
  },
  view: (h, model) => {
    const { checking, checkProblem, release, confirming, starting, followed, problem } = model;
    const { update, progress: following, gates } = h.queries;
    const gate = gateOf(gates, UPDATE);
    const status = retainedQueryValue(update);
    const progress = retainedQueryValue(following);
    const busy = (followed !== null && isUnderWay(progress)) || status?.inProgress === true;
    const offered = status === null || busy ? null : offeredRelease(status);
    const running = status?.version ?? "";
    const target = release?.version ?? "";
    return h.div.class("contents").children(
      TitledGroup(h, {
        id: h.id("updates"),
        icon: "download",
        title: "Updates",
        actions: [
          GatedButton(h, {
            key: "check",
            props: {
              label: offered === null ? "Check for updates" : "Check",
              icon: "refresh",
              gate,
              loading: checking,
              disabled: busy,
            },
            onEmit: { Pressed: () => Message.ClickedCheck() },
          }),
          offered === null
            ? null
            : GatedButton(h, {
                key: "update",
                props: {
                  label: "Update",
                  icon: "download",
                  variant: "default",
                  gate,
                },
                onEmit: { Pressed: () => Message.ClickedUpdate({ release: offered }) },
              }),
        ],
        children: [
          checkProblem === null
            ? null
            : h.div.class("px-4 pt-4").children(
                ProblemBanner(h, {
                  title: "Could not check for updates",
                  error: checkProblem,
                  retry: { onPress: Message.ClickedCheck(), pending: checking },
                }),
              ),
          h.div.class("contents").children(
            ReadState(h, {
              result: update,
              what: "the update status",
              className: "p-4",
              children: (read) => [
                ValueRow(h, {
                  key: "running",
                  label: "Running version",
                  children: [h.span.class("font-mono text-xs").children(read.version)],
                }),
                ValueRow(h, {
                  key: "latest",
                  label: "Latest release",
                  description:
                    read.available === null
                      ? undefined
                      : [
                          "Checked ",
                          RelativeTime(h, {
                            key: "checked",
                            props: { at: read.available.checkedAt },
                          }),
                        ],
                  short: true,
                  children: LatestRelease(h, read),
                }),
                ValueRow(h, {
                  key: "last",
                  label: "Last update or restart",
                  description:
                    read.record === null
                      ? undefined
                      : [
                          RelativeTime(h, {
                            key: "updated",
                            props: { at: read.record.updatedAt },
                          }),
                        ],
                  short: true,
                  children: LastUpdate(h, read),
                }),
                WideRow(h, {
                  key: "state",
                  children: [
                    read.supported
                      ? null
                      : Callout(h, {
                          tone: "note",
                          title: "Updating from the panel is off",
                          children: [read.unsupportedReason],
                        }),
                    followed !== null &&
                    (!isEnded(progress) || read.record?.updateId === followed.updateId)
                      ? Followed(
                          h,
                          progress ??
                            UpdateProgress.Working({
                              label: `Updating to ${followed.targetVersion}`,
                              step: 1,
                            }),
                          read,
                        )
                      : LastOutcome(h, read, progress),
                  ],
                }),
              ],
            }),
          ),
        ],
      }),
      ConfirmDialog(h, {
        key: "confirm",
        props: {
          open: confirming,
          title: `Update Alloco to ${target}?`,
          description: `Alloco ${running} stops and ${target} takes its place. The panel and API are unreachable for about 15 to 60 seconds. Servers keep running. If ${target} does not stay ready, the node goes back to ${running} on its own, database included.`,
          confirmLabel: `Update to ${target}`,
          pending: starting,
          problem,
        },
        onEmit: {
          Confirmed: () => Message.ConfirmedUpdate(),
          Closed: () => Message.ClosedDialog(),
        },
      }),
    );
  },
});
