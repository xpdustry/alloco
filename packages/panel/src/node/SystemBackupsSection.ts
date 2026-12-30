import { type Access, Bytes, System } from "@alloco/contract";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { ListSystemBackups } from "../access/accountOrgNodeApi.ts";
import { type Gate, gateOf } from "../api/accessGates.ts";
import { CheckAccess } from "../api/sharedQueries.ts";
import { BackupEntry, BackupRows } from "../backups/BackupEntry.ts";
import { Badge } from "../ui/Badge.ts";
import { copiedNotice, CopyText } from "../ui/CopyValue.ts";
import { EmptyState } from "../ui/EmptyState.ts";
import { GatedButton } from "../ui/GatedButton.ts";
import { makeConfirmAction } from "../ui/makeConfirmAction.ts";
import { Menu, type MenuEntry } from "../ui/Menu.ts";
import { failureNotice, notice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { ReadState } from "../ui/ReadState.ts";
import { formatExact, RelativeTime } from "../ui/RelativeTime.ts";
import { TitledGroup } from "../ui/TitledGroup.ts";
import { CreateSystemBackup, DeleteSystemBackup } from "./nodeCommands.ts";

const { definition: DeleteSystemBackupDialog } = makeConfirmAction({
  name: "DeleteSystemBackupDialog",
  target: System.SystemBackup,
  describe: (deleting) => ({
    title: "Delete database backup?",
    description: `The alloco.db backup from ${formatExact(deleting.createdAt)} (${Bytes.format(deleting.sizeBytes)}) will be permanently deleted from this node. Off-site copies stay in the bucket.`,
    confirmLabel: "Delete backup",
  }),
  run: ({ id }) => DeleteSystemBackup.make({ params: { backupId: id } }),
  done: "Backup deleted",
});

const SystemBackupsMessage = UiSchema.TaggedEnum({
  ClickedCreate: {},
  SucceededCreate: {},
  FailedCreate: { problem: Problem },
  Picked: { action: Schema.String, backup: System.SystemBackup },
  SettledCopy: { what: Schema.String, text: Schema.String, copied: Schema.Boolean },
  ClosedDialog: {},
});
const Message = SystemBackupsMessage;
type Message = typeof Message.Type;

const CREATE: Access.Check = { action: "systemBackup.create", targets: {} };
const DELETE: Access.Check = { action: "systemBackup.delete", targets: {} };

const COPIES = {
  id: { label: "Copy backup ID", what: "Backup ID" },
  sha256: { label: "Copy SHA-256", what: "SHA-256" },
} as const;
const Copyable = Schema.Literals(["id", "sha256"]);

const isCopyable = Schema.is(Copyable);

const actionsOf = ({ allowed, reason }: Gate): ReadonlyArray<MenuEntry> => [
  { value: "id", label: COPIES.id.label, icon: "copy" },
  { value: "sha256", label: COPIES.sha256.label, icon: "copy" },
  {
    value: "delete",
    label: "Delete…",
    icon: "trash",
    danger: true,
    separated: true,
    ...(allowed ? {} : { disabled: true, ...(reason === null ? {} : { note: reason }) }),
  },
];

const KINDS = {
  manual: { label: "Manual backup", icon: "archive" },
  scheduled: { label: "Scheduled backup", icon: "calendar" },
} as const;

export const SystemBackupsSection = Html.component({
  name: "SystemBackupsSection",
  model: Schema.Struct({
    creating: Schema.Boolean,
    deleting: Schema.NullOr(System.SystemBackup),
  }),
  message: Message,
  queries: {
    backups: { query: ListSystemBackups, args: () => ({}) },
    gates: { query: CheckAccess, args: () => ({ checks: [CREATE, DELETE] }) },
  },
}).make({
  init: () => ({
    creating: false,
    deleting: null,
  }),
  update: {
    ClickedCreate: ($) =>
      $.model.creating
        ? $.model
        : $.evolve({ creating: true }).run(
            CreateSystemBackup.make({}).pipe(
              Command.match({
                onSuccess: () => Message.SucceededCreate(),
                onFailure: (error) => Message.FailedCreate({ problem: problemOf(error) }),
              }),
            ),
          ),
    SucceededCreate: ($) =>
      $.evolve({ creating: false }).send(ToastProvider, notice("success", "Backup created")),
    FailedCreate: ($, { problem }) =>
      $.evolve({ creating: false }).send(
        ToastProvider,
        failureNotice("Could not create the backup", problem),
      ),
    Picked: ($, { action, backup }) =>
      isCopyable(action)
        ? $.run(
            CopyText.make({ text: Redacted.make(backup[action]) }).pipe(
              Command.map((copied) =>
                Message.SettledCopy({ what: COPIES[action].what, text: backup[action], copied }),
              ),
            ),
          )
        : $.evolve({ deleting: backup }),
    SettledCopy: ($, { what, text, copied }) =>
      $.send(ToastProvider, copiedNotice(what, copied, text)),
    ClosedDialog: ($) => $.evolve({ deleting: null }),
  },
  view: (h, { creating, deleting }) => {
    const { backups, gates } = h.queries;
    const remove = gateOf(gates, DELETE);
    return h.div.class("contents").children(
      TitledGroup(h, {
        id: h.id("backups"),
        icon: "database",
        title: "Database backups",
        description: "Backups include alloco.db, with its secrets encrypted by the master key.",
        actions: [
          GatedButton(h, {
            key: "create",
            props: {
              label: "Create backup",
              icon: "archive",
              gate: gateOf(gates, CREATE),
              loading: creating,
            },
            onEmit: { Pressed: () => Message.ClickedCreate() },
          }),
        ],
        children: ReadState(h, {
          result: backups,
          what: "the database backups",
          className: "p-4",
          children: ({ backups: list }) => [
            list.length === 0
              ? EmptyState(h, { icon: "database", title: "No database backups yet" })
              : BackupRows(
                  h,
                  "Database backups",
                  list.map((backup) =>
                    BackupEntry(h, {
                      id: backup.id,
                      icon: KINDS[backup.kind].icon,
                      kind: KINDS[backup.kind].label,
                      sizeBytes: backup.sizeBytes,
                      children: [
                        h.div.class("flex items-center gap-2 text-sm text-foreground").children(
                          RelativeTime(h, {
                            key: `created:${backup.id}`,
                            props: { at: backup.createdAt },
                          }),
                          backup.kind === "manual"
                            ? Badge(h, { variant: "info" }).children("Manual")
                            : null,
                        ),
                      ],
                      menu: [
                        Menu(h, {
                          key: `menu:${backup.id}`,
                          props: {
                            endsRow: true,
                            label: `Actions for the database backup from ${formatExact(backup.createdAt)}`,
                            entries: actionsOf(remove),
                          },
                          onEmit: {
                            Picked: ({ value }) => Message.Picked({ action: value, backup }),
                          },
                        }),
                      ],
                    }),
                  ),
                ),
          ],
        }),
      }),
      DeleteSystemBackupDialog(h, {
        key: "delete",
        props: { target: deleting },
        onEmit: { Closed: () => Message.ClosedDialog() },
      }),
    );
  },
});
