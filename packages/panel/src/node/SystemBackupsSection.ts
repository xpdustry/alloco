import { type Access, Bytes, System } from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { ListSystemBackups } from "../access/accountOrgNodeApi.ts";
import { gateOf } from "../api/accessGates.ts";
import { CheckAccess } from "../api/sharedQueries.ts";
import { Badge } from "../ui/Badge.ts";
import { CopyValue } from "../ui/CopyValue.ts";
import { EmptyState } from "../ui/EmptyState.ts";
import { GatedButton } from "../ui/GatedButton.ts";
import { makeConfirmAction } from "../ui/makeConfirmAction.ts";
import { failureNotice, notice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { ReadState } from "../ui/ReadState.ts";
import { formatExact, RelativeTime } from "../ui/RelativeTime.ts";
import { RemoveButton } from "../ui/RemoveButton.ts";
import {
  COLUMN_CELL,
  COLUMN_ROW,
  nextSort,
  Sort,
  SortedTable,
  sortedRows,
} from "../ui/SortedTable.ts";
import { TitledGroup } from "../ui/TitledGroup.ts";
import { CreateSystemBackup, DeleteSystemBackup } from "./nodeCommands.ts";

type Backup = System.SystemBackup;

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
  ClickedSort: { by: Schema.String },
  ClickedDelete: { backup: System.SystemBackup },
  ClosedDialog: {},
});
const Message = SystemBackupsMessage;
type Message = typeof Message.Type;

const CREATE: Access.Check = { action: "systemBackup.create", targets: {} };
const DELETE: Access.Check = { action: "systemBackup.delete", targets: {} };

const SORTS = {
  created: (backup: Backup) => DateTime.toEpochMillis(backup.createdAt),
  size: (backup: Backup) => backup.sizeBytes,
};

const Copied = (h: Html.H<Message>, backup: Backup) =>
  h.div
    .class(
      "flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground copy-room",
    )
    .children(
      CopyValue(h, {
        key: `id:${backup.id}`,
        props: { text: backup.id, what: "Backup ID", long: "wrap" },
      }),
      h.span.class("inline-flex min-w-0 items-center gap-1.5").children(
        "SHA-256",
        h.span.class("inline-flex w-28 min-w-0").children(
          CopyValue(h, {
            key: `sha:${backup.id}`,
            props: { text: backup.sha256, what: "SHA-256" },
          }),
        ),
      ),
    );

export const SystemBackupsSection = Html.component({
  name: "SystemBackupsSection",
  model: Schema.Struct({
    sort: Sort,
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
    sort: null,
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
    ClickedSort: ($, { by }) => $.evolve({ sort: (sort) => nextSort(sort, by) }),
    ClickedDelete: ($, { backup }) => $.evolve({ deleting: backup }),
    ClosedDialog: ($) => $.evolve({ deleting: null }),
  },
  view: (h, { sort, creating, deleting }) => {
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
              : SortedTable(h, {
                  label: "Database backups",
                  layout: "columns",
                  className: "table-fixed",
                  sort,
                  onSort: (by) => Message.ClickedSort({ by }),
                  columns: [
                    { id: "created", label: "Created", sorts: true },
                    { id: "size", label: "Size", sorts: true, className: "w-32 phone:hidden" },
                    { id: "actions", label: "Actions", hidden: true, className: "w-16" },
                  ],
                  rows: sortedRows(list, sort, SORTS).map((backup) =>
                    h.tr
                      .key(backup.id)
                      .class(COLUMN_ROW)
                      .children(
                        h.td.class(COLUMN_CELL, "py-2").children(
                          h.div.class("flex flex-wrap items-center gap-x-2 gap-y-1").children(
                            RelativeTime(h, {
                              key: `created:${backup.id}`,
                              props: { at: backup.createdAt },
                            }),
                            Badge(h, {
                              variant: backup.kind === "manual" ? "info" : "secondary",
                            }).children(backup.kind === "manual" ? "Manual" : "Scheduled"),
                            h.span
                              .class("text-xs text-muted-foreground tabular-nums desk:hidden")
                              .children(Bytes.format(backup.sizeBytes)),
                          ),
                          Copied(h, backup),
                        ),
                        h.td
                          .class(
                            COLUMN_CELL,
                            "phone:hidden text-xs whitespace-nowrap text-muted-foreground tabular-nums",
                          )
                          .children(Bytes.format(backup.sizeBytes)),
                        h.td.class(COLUMN_CELL, "text-right").children(
                          RemoveButton(h, {
                            key: `delete:${backup.id}`,
                            label: "Delete backup",
                            gate: remove,
                            onPress: Message.ClickedDelete({ backup }),
                          }),
                        ),
                      ),
                  ),
                }),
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
