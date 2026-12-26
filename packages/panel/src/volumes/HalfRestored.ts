import { type Access, Backups, Ids, Runtime } from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { Command, type Query, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { ALLOWED, deniedBecause } from "../account/shared/accessGates.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { CheckAccess, decisionsOf, GetOperation } from "../api/sharedQueries.ts";
import { withSecrets } from "../backups/backupAccess.ts";
import {
  AcceptVolumeFiles,
  ListProjectBackups,
  PreviewVolumeFiles,
} from "../backups/backupsApi.ts";
import { serversOf, theServers } from "../backups/backupWording.ts";
import { paths } from "../navigation/routes.ts";
import { gatesOf } from "../operations/accessChecks.ts";
import { Button, buttonLook } from "../ui/Button.ts";
import { Callout } from "../ui/Callout.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.ts";
import { plural } from "../ui/format.ts";
import { GatedButton } from "../ui/GatedButton.ts";
import { Icon } from "../ui/Icons.ts";
import { Link } from "../ui/Link.ts";
import { notice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { formatRelative, nowStream, RelativeTime } from "../ui/RelativeTime.ts";
import { stoppedRestore } from "./stoppedRestore.ts";

const HalfRestoredEvents = UiSchema.TaggedEnum({
  AskedRestore: { backup: Backups.Backup },
  AskedSteps: { operationId: Ids.OperationId },
});
const HalfRestoredMessage = UiSchema.TaggedEnum({
  ClickedRestore: { backup: Backups.Backup },
  ClickedSteps: { operationId: Ids.OperationId },
  ToggledKeep: { keeping: Schema.Boolean },
  ConfirmedKeep: {},
  SucceededKeep: {},
  FailedKeep: { problem: Problem },
  Ticked: { now: Schema.DateTimeUtc },
});
type H = Html.H<typeof HalfRestoredMessage.Type>;

const checksOf = ({ id, projectId }: Runtime.Volume): ReadonlyArray<Access.Check> => [
  { action: "volume.restore", targets: { volume: id } },
  { action: "secret.reveal", targets: { scope: `project:${projectId}` } },
];

const statusOf = (volume: Runtime.Volume, waits: boolean) => {
  const servers = serversOf(volume);
  const stays =
    servers.length === 0
      ? "no server can use this volume"
      : `the ${theServers(servers)} ${servers.length === 1 ? "stays" : "stay"} stopped`;
  if (waits) return `Retry to finish the restore, as ${stays} until then.`;
  return `${stays.charAt(0).toUpperCase()}${stays.slice(1)} and backups are paused.`;
};

/** One sentence about the files from before, which are what someone fears for. */
const Safety = (
  h: H,
  { safety, available, waits }: NonNullable<ReturnType<typeof stoppedRestore>>,
  { backup, denied }: { readonly backup: Backups.Backup | null; readonly denied: boolean },
) => {
  if (!available) {
    const lost =
      safety === null
        ? "There is no backup from before the restore"
        : "The safety backup is missing";
    if (waits) return h.p(`${lost}.`);
    return h.p(
      denied
        ? `${lost}, and you do not have permission to restore another one.`
        : `${lost}, so choose another one to restore.`,
    );
  }
  const safe = "The files from before the restore are safe";
  if (denied) return h.p(`${safe}, but you do not have permission to restore them.`);
  return backup === null
    ? h.p(`${safe} in a backup.`)
    : h.p.children(
        `${safe} in a backup taken `,
        RelativeTime(h, { key: "taken", props: { at: backup.createdAt } }),
        ".",
      );
};

const OpenBackups = (h: H, orgId: Ids.OrgId, { mounters: [mounter] }: Runtime.Volume) =>
  Link(
    h,
    mounter === undefined
      ? paths.feed(orgId, "backups")
      : paths.server(mounter.unitId, "backups", orgId),
  )
    .class(buttonLook({ size: "sm", variant: "default" }))
    .children(Icon(h, "archive"), "Open Backups");

const keepingLines = ({ incomplete }: Runtime.Volume, now: DateTime.Utc) => {
  if (incomplete === undefined) return [];
  const { files, safetyAt, starts = [] } = incomplete;
  return [
    files === undefined
      ? "The files there now could not be counted"
      : `${plural(files, "file")} ${files === 1 ? "is" : "are"} there now`,
    safetyAt == null
      ? "There is no safety backup to go back to"
      : `Alloco may later delete the safety backup taken ${formatRelative(DateTime.makeUnsafe(safetyAt), now)}`,
    starts.length === 0
      ? "No server starts"
      : `The ${theServers(starts)} ${starts.length === 1 ? "starts" : "start"}`,
  ];
};

const previewOf = (read: Query.Result<typeof PreviewVolumeFiles>) =>
  retainedQueryValue(read)?.volume ?? null;

/** Why a volume is locked after a restore that did not finish, and the way out. */
export const HalfRestored = Html.component({
  name: "HalfRestored",
  props: Schema.Struct({ orgId: Ids.OrgId, volume: Runtime.Volume }),
  model: Schema.Struct({
    keeping: Schema.Boolean,
    pending: Schema.Boolean,
    problem: Schema.NullOr(Problem),
    now: Schema.NullOr(Schema.DateTimeUtc),
  }),
  message: HalfRestoredMessage,
  events: HalfRestoredEvents,
  queries: {
    operation: {
      query: GetOperation,
      args: ({ props }) => {
        const operationId = props.volume.incomplete?.operation ?? null;
        return operationId === null ? undefined : { params: { operationId } };
      },
    },
    backups: {
      query: ListProjectBackups,
      args: ({ props: { volume } }) =>
        volume.incomplete?.available === true
          ? { params: { projectId: volume.projectId } }
          : undefined,
    },
    access: {
      query: CheckAccess,
      args: ({ props }) => ({ checks: checksOf(props.volume) }),
    },
    preview: {
      query: PreviewVolumeFiles,
      args: ({ props, model }) =>
        model.keeping ? { params: { volumeId: props.volume.id } } : undefined,
    },
  },
}).make({
  init: () => ({ keeping: false, pending: false, problem: null, now: null }),
  subscriptions: ({ model }) =>
    model.keeping ? [nowStream((now) => HalfRestoredMessage.Ticked({ now }))] : [],
  update: {
    Ticked: ($, { now }) => $.evolve({ now }),
    ClickedRestore: ($, { backup }) => $.emit(HalfRestoredEvents.AskedRestore({ backup })),
    ClickedSteps: ($, { operationId }) => $.emit(HalfRestoredEvents.AskedSteps({ operationId })),
    ToggledKeep: ($, { keeping }) => $.evolve({ keeping, problem: null }),
    ConfirmedKeep: ($) => {
      const seen = previewOf($.queries.preview);
      return seen === null || $.model.pending
        ? $.model
        : $.evolve({ pending: true, problem: null }).run(
            AcceptVolumeFiles.make({
              params: { volumeId: seen.id },
              payload: { revision: seen.revision },
            }).pipe(
              Command.match({
                onSuccess: () => HalfRestoredMessage.SucceededKeep(),
                onFailure: (error) => HalfRestoredMessage.FailedKeep({ problem: problemOf(error) }),
              }),
            ),
          );
    },
    SucceededKeep: ($) =>
      $.evolve({ keeping: false, pending: false }).send(
        ToastProvider,
        notice("success", "Files kept"),
      ),
    FailedKeep: ($, { problem }) => $.evolve({ pending: false, problem }),
  },
  view: (h, { keeping, pending, problem, now }) => {
    const { orgId, volume } = h.props;
    const stopped = stoppedRestore(volume, h.queries.operation);
    if (stopped === null) return h.div.attr("hidden", "");
    const { operationId, waits } = stopped;
    const gate = gatesOf(h.queries.access);
    const own = gate(0);
    const backup = stopped.available
      ? (retainedQueryValue(h.queries.backups)?.backups.find(({ id }) => id === stopped.safety) ??
        null)
      : null;
    const restore = backup === null ? own : withSecrets(backup, own, gate(1), "restore");
    const denied = decisionsOf(h.queries.access) !== null && !restore.allowed;
    const act = () => {
      if (waits || denied) return null;
      return backup === null
        ? OpenBackups(h, orgId, volume)
        : GatedButton(h, {
            key: "restore",
            props: {
              label: "Restore the safety backup",
              icon: "restart",
              size: "sm",
              variant: "default",
              opensDialog: true,
              gate: restore.allowed
                ? ALLOWED
                : deniedBecause(restore.reason ?? "Permission denied."),
            },
            onEmit: { Pressed: () => HalfRestoredMessage.ClickedRestore({ backup }) },
          });
    };
    const { preview } = h.queries;
    const seen = previewOf(preview);
    return h.div.children(
      Callout(h, {
        tone: "warning",
        title: stopped.title,
        children: [h.p(statusOf(volume, waits)), Safety(h, stopped, { backup, denied })],
        actions: [
          act(),
          operationId === null
            ? null
            : Button(h, {
                size: "sm",
                variant: waits ? "default" : "ghost",
                opensDialog: true,
                onPress: HalfRestoredMessage.ClickedSteps({ operationId }),
                children: [waits ? "Resolve" : "View steps"],
              }),
          waits || !own.allowed
            ? null
            : Button(h, {
                size: "sm",
                variant: "ghost",
                opensDialog: true,
                onPress: HalfRestoredMessage.ToggledKeep({ keeping: true }),
                children: ["Keep the files as they are"],
              }),
        ],
      }),
      ConfirmDialog(h, {
        key: "keep",
        props: {
          open: keeping,
          title: "Keep the files as they are?",
          description: "Some files may be missing or from before the restore.",
          lines: seen === null || now === null ? [] : keepingLines(seen, now),
          confirmLabel: "Keep the files",
          confirmDisabled: seen === null,
          pending,
          problem: problem ?? (AsyncResult.isFailure(preview) ? problemOf(preview.cause) : null),
        },
        onEmit: {
          Confirmed: () => HalfRestoredMessage.ConfirmedKeep(),
          Closed: () => HalfRestoredMessage.ToggledKeep({ keeping: false }),
        },
      }),
    );
  },
});
