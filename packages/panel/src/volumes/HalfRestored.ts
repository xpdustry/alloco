import { type Access, Backups, Ids, Runtime } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { ALLOWED, deniedBecause } from "../account/shared/accessGates.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { CheckAccess, decisionsOf, GetOperation } from "../api/sharedQueries.ts";
import { withSecrets } from "../backups/backupAccess.ts";
import { ListProjectBackups } from "../backups/backupsApi.ts";
import { listed, serversOf } from "../backups/backupWording.ts";
import { paths } from "../navigation/routes.ts";
import { gatesOf } from "../operations/accessChecks.ts";
import { Button, buttonLook } from "../ui/Button.ts";
import { Callout } from "../ui/Callout.ts";
import { CopyValue } from "../ui/CopyValue.ts";
import { Dialog } from "../ui/Dialog.ts";
import { GatedButton } from "../ui/GatedButton.ts";
import { Icon } from "../ui/Icons.ts";
import { Link } from "../ui/Link.ts";
import { RelativeTime } from "../ui/RelativeTime.ts";
import { stoppedWrite } from "./stoppedWrite.ts";

const HalfRestoredEvents = UiSchema.TaggedEnum({
  AskedRestore: { backup: Backups.Backup },
  AskedSteps: { operationId: Ids.OperationId },
});
const Message = UiSchema.TaggedEnum({
  ClickedRestore: { backup: Backups.Backup },
  ClickedSteps: { operationId: Ids.OperationId },
  ToggledKeep: { keeping: Schema.Boolean },
});
type H = Html.H<typeof Message.Type>;

const checksOf = ({ id, projectId }: Runtime.Volume): ReadonlyArray<Access.Check> => [
  { action: "volume.restore", targets: { volume: id } },
  { action: "secret.reveal", targets: { scope: `project:${projectId}` } },
];

const statusOf = (volume: Runtime.Volume, what: string, waits: boolean) => {
  const servers = serversOf(volume);
  const stays =
    servers.length === 0
      ? "No server can use this volume"
      : `${listed(servers)} ${servers.length === 1 ? "stays" : "stay"} stopped`;
  return waits
    ? `${stays} until you retry or abandon the ${what}.`
    : `${stays} and backups are paused.`;
};

/** One sentence about the files from before, which are what someone fears for. */
const Safety = (
  h: H,
  { safety, available }: NonNullable<Runtime.Volume["incomplete"]>,
  what: string,
  { backup, denied, waits }: { backup: Backups.Backup | null; denied: boolean; waits: boolean },
) => {
  const lost =
    safety === null ? `There is no backup from before the ${what}` : "The safety backup is missing";
  if (!available && waits) return h.p(`${lost}.`);
  if (!available)
    return h.p(
      denied
        ? `${lost}, and you do not have permission to restore another one.`
        : `${lost}, so choose another one to restore.`,
    );
  const safe = `The files from before the ${what} are safe`;
  if (denied) return h.p(`${safe}, but you do not have permission to restore them.`);
  return backup === null
    ? h.p(`${safe} in a backup.`)
    : h.p.children(
        `${safe} in a backup of `,
        RelativeTime(h, { key: "taken", props: { at: backup.createdAt } }),
        ".",
      );
};

const OpenBackups = (h: H, orgId: Ids.OrgId, volume: Runtime.Volume) => {
  const [mounter] = volume.mounters;
  const to =
    mounter === undefined
      ? paths.feed(orgId, "backups")
      : paths.server(mounter.unitId, "backups", orgId);
  return Link(h, to)
    .class(buttonLook({ size: "sm", variant: "default" }))
    .children(Icon(h, "archive"), "Open Backups");
};

/** Why a volume is locked after a write that did not finish, and the way out. */
export const HalfRestored = Html.component({
  name: "HalfRestored",
  props: Schema.Struct({ orgId: Ids.OrgId, volume: Runtime.Volume }),
  model: Schema.Struct({ keeping: Schema.Boolean }),
  message: Message,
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
      args: ({ props }) =>
        props.volume.incomplete === undefined ? undefined : { checks: checksOf(props.volume) },
    },
  },
}).make({
  init: () => ({ keeping: false }),
  update: {
    ClickedRestore: ($, { backup }) => $.emit(HalfRestoredEvents.AskedRestore({ backup })),
    ClickedSteps: ($, { operationId }) => $.emit(HalfRestoredEvents.AskedSteps({ operationId })),
    ToggledKeep: ($, { keeping }) => $.set({ keeping }),
  },
  view: (h, { keeping }) => {
    const { orgId, volume } = h.props;
    const { incomplete } = volume;
    const write = incomplete === undefined ? null : stoppedWrite(incomplete, h.queries.operation);
    if (incomplete === undefined || write === null) return h.div.attr("hidden", "");
    const { what, operationId, waits } = write;
    const gate = gatesOf(h.queries.access);
    const own = gate(0);
    const checking = decisionsOf(h.queries.access) === null;
    const backup = incomplete.available
      ? (retainedQueryValue(h.queries.backups)?.backups.find(
          ({ id }) => id === incomplete.safety,
        ) ?? null)
      : null;
    const restore = backup === null ? own : withSecrets(backup, own, gate(1), "restore");
    const denied = !checking && !restore.allowed;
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
            onEmit: { Pressed: () => Message.ClickedRestore({ backup }) },
          });
    };
    return h.div.children(
      Callout(h, {
        tone: "warning",
        title: write.title,
        children: [
          h.p(statusOf(volume, what, waits)),
          Safety(h, incomplete, what, { backup, denied, waits }),
        ],
        actions: [
          act(),
          operationId === null
            ? null
            : Button(h, {
                size: "sm",
                variant: waits ? "default" : "ghost",
                opensDialog: true,
                onPress: Message.ClickedSteps({ operationId }),
                children: [waits ? "Resolve" : "View steps"],
              }),
          waits || !own.allowed
            ? null
            : Button(h, {
                size: "sm",
                variant: "ghost",
                opensDialog: true,
                onPress: Message.ToggledKeep({ keeping: true }),
                children: ["Keep the files as they are"],
              }),
        ],
      }),
      Dialog(h, {
        key: "keep",
        open: keeping,
        title: "Keep the files as they are?",
        description: `Some files may be missing or from before the ${what}. Run this command to use them anyway.`,
        onClose: Message.ToggledKeep({ keeping: false }),
        body: () => [
          CopyValue(h, {
            key: "accept",
            props: {
              what: "Command",
              text: `alloco volume accept-files ${volume.id}`,
              long: "frame",
            },
          }),
        ],
        footer: () => [
          Button(h, {
            onPress: Message.ToggledKeep({ keeping: false }),
            children: ["Close"],
          }),
        ],
      }),
    );
  },
});
