import { type Access, Backups, Ids, Runtime } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { ALLOWED, deniedBecause } from "../account/shared/accessGates.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { CheckAccess, decisionsOf, GetOperation } from "../api/sharedQueries.ts";
import { withSecrets } from "../backups/backupAccess.ts";
import { ListProjectBackups } from "../backups/backupsApi.ts";
import { serversOf, theServers } from "../backups/backupWording.ts";
import { paths } from "../navigation/routes.ts";
import { gatesOf } from "../operations/accessChecks.ts";
import { Button, buttonLook } from "../ui/Button.ts";
import { Callout } from "../ui/Callout.ts";
import { GatedButton } from "../ui/GatedButton.ts";
import { Icon } from "../ui/Icons.ts";
import { Link } from "../ui/Link.ts";
import { RelativeTime } from "../ui/RelativeTime.ts";
import { stoppedRestore } from "./stoppedRestore.ts";

const HalfRestoredEvents = UiSchema.TaggedEnum({
  AskedRestore: { backup: Backups.Backup },
  AskedSteps: { operationId: Ids.OperationId },
  AskedKeep: {},
});
const HalfRestoredMessage = UiSchema.TaggedEnum({
  ClickedRestore: { backup: Backups.Backup },
  ClickedSteps: { operationId: Ids.OperationId },
  ClickedKeep: {},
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

const OpenBackups = (h: H, orgId: Ids.OrgId, { id, projectId, mounters }: Runtime.Volume) =>
  Link(h, paths.restoreInto({ volumeId: id, projectId, unitId: mounters[0]?.unitId }, orgId))
    .class(buttonLook({ size: "sm", variant: "default" }))
    .children(Icon(h, "archive"), "Open Backups");

/** Why a volume is locked after a restore that did not finish, and the way out. */
export const HalfRestored = Html.component({
  name: "HalfRestored",
  props: Schema.Struct({ orgId: Ids.OrgId, volume: Runtime.Volume }),
  model: Schema.Null,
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
  },
}).make({
  init: () => null,
  update: {
    ClickedRestore: ($, { backup }) => $.emit(HalfRestoredEvents.AskedRestore({ backup })),
    ClickedSteps: ($, { operationId }) => $.emit(HalfRestoredEvents.AskedSteps({ operationId })),
    ClickedKeep: ($) => $.emit(HalfRestoredEvents.AskedKeep()),
  },
  view: (h) => {
    const { orgId, volume } = h.props;
    const found = stoppedRestore(volume, h.queries.operation);
    if (found === null) return h.div.attr("hidden", "");
    if (found.hidden !== null)
      return h.div.children(
        Callout(h, {
          tone: "warning",
          title: found.title,
          children: [h.p(statusOf(volume, false)), h.p(found.hidden)],
        }),
      );
    const listed =
      retainedQueryValue(h.queries.backups)?.backups.find(({ id }) => id === found.safety) ?? null;
    /** The list of backups can hear of a lost archive before the volume does. */
    const stopped = {
      ...found,
      available: found.available && (listed === null || listed.state === "done"),
    };
    const { operationId, waits } = stopped;
    const gate = gatesOf(h.queries.access);
    const own = gate(0);
    const backup = stopped.available ? listed : null;
    const restore = backup === null ? own : withSecrets(backup, own, gate(1), "restore");
    const checked = decisionsOf(h.queries.access) !== null;
    const denied = checked && !restore.allowed;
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
    const resolves = waits && own.allowed;
    return h.div.children(
      Callout(h, {
        tone: "warning",
        title: stopped.title,
        children: [
          h.p(statusOf(volume, resolves)),
          waits && checked && !own.allowed
            ? h.p("Ask someone who may restore this volume to finish the restore.")
            : Safety(h, stopped, { backup, denied }),
        ],
        actions: [
          act(),
          operationId === null
            ? null
            : Button(h, {
                size: "sm",
                variant: resolves ? "default" : "ghost",
                opensDialog: true,
                onPress: HalfRestoredMessage.ClickedSteps({ operationId }),
                children: [resolves ? "Resolve" : "View steps"],
              }),
          waits || !own.allowed
            ? null
            : Button(h, {
                size: "sm",
                variant: "ghost",
                opensDialog: true,
                onPress: HalfRestoredMessage.ClickedKeep(),
                children: ["Keep the files as they are"],
              }),
        ],
      }),
    );
  },
});
