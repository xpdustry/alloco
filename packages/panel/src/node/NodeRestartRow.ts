import { type Access, System } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { gateOf } from "../account/shared/accessGates.ts";
import { GetSystemUpdate } from "../account/shared/accountOrgNodeApi.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { CheckAccess } from "../api/sharedQueries.ts";
import { Callout } from "../ui/Callout.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.ts";
import { WideRow } from "../ui/FormRows.ts";
import { GatedButton } from "../ui/GatedButton.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { FollowSystemUpdate, RefreshAfterUpdate } from "./followSystemUpdate.ts";
import { hostCommand } from "./hostCommand.ts";
import { RestartNode } from "./nodeCommands.ts";
import { listed, recreatesGateway, RESTART_LABELS } from "./nodeSettingsDraft.ts";
import { FollowedUpdate, isEnded, isUnderWay, type UpdateProgress } from "./updateProgress.ts";

const NodeRestartMessage = UiSchema.TaggedEnum({
  SavedSettings: {},
  ClickedRestart: {},
  ConfirmedRestart: {},
  StartedRestart: { followed: FollowedUpdate },
  FailedRestart: { problem: Problem },
  ClosedDialog: {},
  SettledRestart: {},
});
const Message = NodeRestartMessage;
type Message = typeof Message.Type;

const RESTART: Access.Check = { action: "system.update", targets: {} };

const Outcome = (h: Html.H<Message>, progress: UpdateProgress, updaterLog: string | undefined) => {
  switch (progress._tag) {
    case "Working":
      return Callout(h, {
        tone: "info",
        title: `${progress.label}…`,
        busy: true,
        children: ["The panel reconnects once alloco answers again."],
      });
    case "Done":
      return Callout(h, { tone: "success", title: "alloco restarted with its new settings." });
    case "RolledBack":
      return Callout(h, {
        tone: "danger",
        raised: true,
        title: "The restart rolled back",
        children: [
          h.p(
            "The restarted node did not stay ready, so alloco runs as it did before. Its saved settings still wait for a restart.",
          ),
          progress.failure === null ? null : h.p(progress.failure),
        ],
      });
    case "Interrupted":
    case "Stalled":
    case "TimedOut":
      return Callout(h, {
        tone: "warning",
        title: "The restart has not finished",
        children: [
          ...hostCommand(
            h,
            "Read the updater's log, as root on the host.",
            updaterLog,
            "Updater log command",
          ),
        ],
      });
  }
};

export const NodeRestartRow = Html.component({
  name: "NodeRestartRow",
  props: Schema.Struct({ settings: System.NodeSettings }),
  model: Schema.Struct({
    confirming: Schema.Boolean,
    starting: Schema.Boolean,
    followed: Schema.NullOr(FollowedUpdate),
    problem: Schema.NullOr(Problem),
  }),
  message: Message,
  queries: {
    gates: { query: CheckAccess, args: () => ({ checks: [RESTART] }) },
    update: { query: GetSystemUpdate, args: () => ({}) },
    progress: {
      query: FollowSystemUpdate,
      args: ({ model }) => model.followed ?? undefined,
      onChange: (result) =>
        isEnded(retainedQueryValue(result)) ? Message.SettledRestart() : undefined,
    },
  },
}).make({
  init: () => ({ confirming: false, starting: false, followed: null, problem: null }),
  onPropsChange: ({ settings }, previous) =>
    settings.revision === previous.settings.revision ? undefined : Message.SavedSettings(),
  update: {
    SavedSettings: ($) =>
      $.model.followed !== null && !isUnderWay(retainedQueryValue($.queries.progress))
        ? $.evolve({ followed: null })
        : $.model,
    ClickedRestart: ($) => $.evolve({ confirming: true, problem: null }),
    ConfirmedRestart: ($) => {
      const version = retainedQueryValue($.queries.update)?.version;
      if ($.model.starting || version === undefined) return $.model;
      return $.evolve({ starting: true, problem: null }).run(
        RestartNode.make({}).pipe(
          Command.match({
            onSuccess: ({ restartId }) =>
              Message.StartedRestart({
                followed: {
                  updateId: restartId,
                  kind: "restart",
                  targetVersion: version,
                  fromVersion: version,
                },
              }),
            onFailure: (error) => Message.FailedRestart({ problem: problemOf(error) }),
          }),
        ),
      );
    },
    StartedRestart: ($, { followed }) =>
      $.set({ confirming: false, starting: false, followed, problem: null }),
    FailedRestart: ($, { problem }) => $.evolve({ starting: false, problem }),
    ClosedDialog: ($) => $.evolve({ confirming: false, problem: null }),
    SettledRestart: ($) => $.run(RefreshAfterUpdate.make().pipe(Command.asNoop)),
  },
  view: (h, { confirming, starting, followed, problem }) => {
    const { pendingRestart, restart } = h.props.settings;
    const progress = retainedQueryValue(h.queries.progress);
    const status = retainedQueryValue(h.queries.update);
    const pending = listed(pendingRestart.map((setting) => RESTART_LABELS[setting]));
    const running = followed !== null && isUnderWay(progress);
    const waits = pendingRestart.length > 0 && !running;
    return WideRow(h, {
      children: [
        followed === null
          ? null
          : Outcome(
              h,
              progress ?? { _tag: "Working", label: "Starting the restart" },
              status?.hostCommands?.updaterLog,
            ),
        waits
          ? Callout(h, {
              tone: "warning",
              title: "Saved, waiting for a restart",
              children: [
                restart.supported
                  ? `${pending}.`
                  : `${pending}. Restart the node container on the host to apply them. ${restart.unsupportedReason ?? ""}`,
              ],
              actions: [
                restart.supported
                  ? GatedButton(h, {
                      key: "restart",
                      props: {
                        label: "Restart alloco",
                        icon: "refresh",
                        size: "sm",
                        gate: gateOf(h.queries.gates, RESTART),
                        disabled: status === null || status.inProgress || status.needsRecovery,
                      },
                      onEmit: { Pressed: () => Message.ClickedRestart() },
                    })
                  : null,
              ],
            })
          : null,
        waits || confirming
          ? ConfirmDialog(h, {
              key: "confirm",
              props: {
                open: confirming,
                title: "Restart alloco?",
                description: `alloco stops and starts again with ${pending}. The panel and API are unreachable for about 15 to 60 seconds. ${
                  recreatesGateway(pendingRestart)
                    ? "The gateway is recreated with its new limits, so sites drop traffic for a few seconds."
                    : "The gateway keeps serving sites."
                } Servers keep running. If alloco does not stay ready, it comes back as it ran before, on its own.`,
                confirmLabel: "Restart",
                pending: starting,
                problem,
              },
              onEmit: {
                Confirmed: () => Message.ConfirmedRestart(),
                Closed: () => Message.ClosedDialog(),
              },
            })
          : null,
      ],
    });
  },
});
