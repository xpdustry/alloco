import { Backups, Ids, Runtime } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { GetOperation } from "../api/sharedQueries.ts";
import { CheckField } from "../operations/CheckField.ts";
import { OperationDetail } from "../operations/OperationDetail.ts";
import { Button } from "../ui/Button.ts";
import { InlineCallout } from "../ui/Callout.ts";
import { DataSize } from "../ui/DataSize.ts";
import { Dialog, DialogCancel } from "../ui/Dialog.ts";
import { Icon } from "../ui/Icons.ts";
import { notice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { formatExact } from "../ui/RelativeTime.ts";
import { RestoreProblem } from "./BackupFormField.ts";
import { RestoreBackup } from "./backupsApi.ts";
import {
  destinationLabel,
  listed,
  restoreHint,
  restoreNotice,
  restoreTitle,
  serversOf,
} from "./backupWording.ts";

const RestoreBackupMessage = UiSchema.TaggedEnum({
  Opened: {},
  ToggledRestart: { startAgain: Schema.Boolean },
  ClickedRestore: {},
  SucceededRestore: { operationId: Ids.OperationId },
  FailedRestore: { problem: Problem },
  ClickedClose: {},
});

const FRESH = { startAgain: true, pending: false, problem: null, operationId: null };

export const RestoreBackupDialog = Html.component({
  name: "RestoreBackupDialog",
  props: Schema.Struct({
    open: Schema.Boolean,
    backup: Backups.Backup,
    volume: Schema.NullOr(Runtime.Volume),
  }),
  model: Schema.Struct({
    startAgain: Schema.Boolean,
    pending: Schema.Boolean,
    problem: Schema.NullOr(Problem),
    operationId: Schema.NullOr(Ids.OperationId),
  }),
  message: RestoreBackupMessage,
  events: UiSchema.TaggedEnum({ Closed: {} }),
  queries: {
    operation: {
      query: GetOperation,
      args: ({ model }) =>
        model.operationId === null ? undefined : { params: { operationId: model.operationId } },
    },
  },
}).make({
  init: () => FRESH,
  onPropsChange: (props, previous) =>
    props.open && !previous.open ? RestoreBackupMessage.Opened() : undefined,
  update: {
    Opened: ($) => $.set(FRESH),
    ToggledRestart: ($, { startAgain }) => $.evolve({ startAgain }),
    ClickedRestore: ($) =>
      $.model.pending || $.model.operationId !== null
        ? $.model
        : $.evolve({ pending: true, problem: null }).run(
            RestoreBackup.make({
              params: { backupId: $.props.backup.id },
              payload: { keepStopped: !$.model.startAgain },
            }).pipe(
              Command.match({
                onSuccess: ({ operationId }) =>
                  RestoreBackupMessage.SucceededRestore({ operationId }),
                onFailure: (error) =>
                  RestoreBackupMessage.FailedRestore({ problem: problemOf(error) }),
              }),
            ),
          ),
    SucceededRestore: ($, { operationId }) =>
      $.evolve({ pending: false, operationId }).send(
        ToastProvider,
        notice(
          "success",
          $.props.backup.kind === "uploaded" ? "Import started" : "Restore started",
        ),
      ),
    FailedRestore: ($, { problem }) => $.evolve({ pending: false, problem }),
    ClickedClose: ($) => $.emit({ _tag: "Closed" }),
  },
  view: (h, model) => {
    const { backup, volume, open } = h.props;
    const { operationId, pending } = model;
    const importing = backup.kind === "uploaded";
    const unknown = model.problem?.unconfirmed === true;
    const into = volume?.name ?? backup.volume.name;
    const servers = volume === null ? [] : serversOf(volume);
    return Dialog(h, {
      open,
      dismissible: !pending,
      title: restoreTitle(
        backup,
        into,
        operationId === null
          ? "unsent"
          : (retainedQueryValue(h.queries.operation)?.operation.state ?? null),
      ),
      ...(operationId === null ? { description: restoreNotice(volume) } : {}),
      onClose: RestoreBackupMessage.ClickedClose(),
      body: () => [
        operationId !== null
          ? OperationDetail(h, { key: operationId, props: { operationId } })
          : h.div.class("flex flex-col gap-4").children(
              h.div
                .class("flex flex-wrap items-center gap-x-4 gap-y-2 border-y py-3 text-xs")
                .children(
                  h.span
                    .class("inline-flex items-center gap-1.5")
                    .children(
                      Icon(h, "calendar", "size-3.5 text-muted-foreground"),
                      formatExact(backup.createdAt),
                    ),
                  h.span
                    .class("inline-flex min-w-0 items-center gap-1.5 wrap-anywhere")
                    .children(
                      Icon(h, "storage", "size-3.5 text-muted-foreground"),
                      destinationLabel(backup.destination),
                    ),
                  backup.sizeBytes === null
                    ? null
                    : DataSize(h, { key: "size", props: { bytes: backup.sizeBytes } }),
                ),
              importing
                ? h.p.children(
                    "Alloco will extract the uploaded archive and rewrite managed files when the servers start.",
                  )
                : null,
              backup.includesManagedFiles
                ? InlineCallout(h, {
                    tone: "warning",
                    text: "Restoring managed files can bring back old secret values.",
                  })
                : null,
              volume === null || servers.length > 0
                ? CheckField(h, {
                    key: "restart",
                    label: `Restart ${servers.length === 1 ? listed(servers) : "servers"} after ${importing ? "importing" : "restoring"}`,
                    description: restoreHint(
                      volume === null ? null : servers,
                      importing,
                      model.startAgain,
                    ),
                    checked: model.startAgain,
                    disabled: pending,
                    onChange: (startAgain) => RestoreBackupMessage.ToggledRestart({ startAgain }),
                  })
                : null,
              model.problem === null ? null : RestoreProblem(h, model.problem, backup.projectId),
            ),
      ],
      footer: (dialog) =>
        operationId !== null || unknown
          ? [Button(h, { onPress: RestoreBackupMessage.ClickedClose(), children: ["Close"] })]
          : [
              DialogCancel(h, dialog, { disabled: pending }),
              Button(h, {
                variant: "destructive",
                loading: pending,
                onPress: RestoreBackupMessage.ClickedRestore(),
                children: [importing ? "Import" : "Restore"],
              }),
            ],
    });
  },
});
