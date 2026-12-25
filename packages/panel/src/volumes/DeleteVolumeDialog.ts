import { Retention, Runtime } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { ListProjectBackups } from "../backups/backupsApi.ts";
import { CheckField } from "../operations/CheckField.ts";
import { Button } from "../ui/Button.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { Dialog, DialogCancel } from "../ui/Dialog.ts";
import { Icon } from "../ui/Icons.ts";
import { notice } from "../ui/notices.ts";
import { TextField } from "../ui/TextField.ts";
import { CodedProblem, codedProblemOf } from "../unit-sections/unitSectionsApi.ts";
import { DeleteVolume } from "../unit-sections/unitVolumesApi.ts";

const DeleteVolumeMessage = UiSchema.TaggedEnum({
  Opened: {},
  UpdatedTyped: { typed: Schema.String },
  ToggledBackups: { deleteBackups: Schema.Boolean },
  ClickedDelete: {},
  ClickedClose: {},
  Succeeded: { name: Schema.String },
  Failed: { problem: CodedProblem },
});

export const DeleteVolumeDialog = Html.component({
  name: "DeleteVolumeDialog",
  props: Schema.Struct({ open: Schema.Boolean, volume: Runtime.Volume }),
  model: Schema.Struct({
    typed: Schema.String,
    deleteBackups: Schema.Boolean,
    pending: Schema.Boolean,
    problem: Schema.NullOr(CodedProblem),
  }),
  message: DeleteVolumeMessage,
  events: UiSchema.TaggedEnum({ Closed: {} }),
  queries: {
    backups: {
      query: ListProjectBackups,
      args: ({ props }) =>
        props.open ? { params: { projectId: props.volume.projectId } } : undefined,
    },
  },
}).make({
  init: () => ({ typed: "", deleteBackups: false, pending: false, problem: null }),
  onPropsChange: (props, previous) =>
    props.open && !previous.open ? DeleteVolumeMessage.Opened() : undefined,
  update: {
    Opened: ($) => $.set({ typed: "", deleteBackups: false, pending: false, problem: null }),
    UpdatedTyped: ($, { typed }) => $.evolve({ typed }),
    ToggledBackups: ($, { deleteBackups }) => $.evolve({ deleteBackups }),
    ClickedDelete: ($) => {
      const { id: volumeId, projectId, name } = $.props.volume;
      if ($.model.pending) return $.model;
      return $.evolve({ pending: true, problem: null }).run(
        DeleteVolume.make({
          projectId,
          volumeId,
          name,
          deleteBackups: $.model.deleteBackups,
        }).pipe(
          Command.match({
            onSuccess: () => DeleteVolumeMessage.Succeeded({ name }),
            onFailure: (error) => DeleteVolumeMessage.Failed({ problem: codedProblemOf(error) }),
          }),
        ),
      );
    },
    ClickedClose: ($) => ($.model.pending ? $.model : $.emit({ _tag: "Closed" })),
    Succeeded: ($, { name }) =>
      $.evolve({ pending: false })
        .send(ToastProvider, notice("success", `${name} deleted`))
        .emit({ _tag: "Closed" }),
    Failed: ($, { problem }) => $.evolve({ pending: false, problem }),
  },
  view: (h, { typed, deleteBackups, pending, problem }) => {
    const { open, volume } = h.props;
    const { name } = volume;
    const listed = retainedQueryValue(h.queries.backups)?.backups;
    const count = listed?.filter(
      (backup) =>
        backup.state !== "failed" &&
        backup.volume.id === volume.id &&
        !Retention.isTransfer(backup.kind),
    ).length;
    const counted = count === undefined ? null : `${count} backup${count === 1 ? "" : "s"}`;
    const undecided = count !== undefined && count > 0 && !deleteBackups;
    return Dialog(h, {
      alert: true,
      key: "delete",
      open,
      title: `Delete ${name}?`,
      description: `All files in ${name} will be deleted. Its disk allocation returns to your organisation’s budget.`,
      dismissible: !pending,
      onClose: DeleteVolumeMessage.ClickedClose(),
      body: () => [
        h.p.class("text-sm font-medium").children("This cannot be undone."),
        count === 0
          ? null
          : h.div.class("flex flex-col gap-2 text-sm text-muted-foreground").children(
              h.p.children(
                `${counted === null ? "Any backups must also be deleted." : `Its ${counted} must also be deleted.`} Restore a backup to another volume first to preserve the data.`,
              ),
              CheckField(h, {
                key: "backups",
                label: counted === null ? "Also delete its backups" : `Also delete its ${counted}`,
                checked: deleteBackups,
                disabled: pending,
                className: "text-foreground",
                onChange: (checked) =>
                  DeleteVolumeMessage.ToggledBackups({ deleteBackups: checked }),
              }),
            ),
        TextField(h, {
          key: "typed",
          label: `Type ${name} to confirm`,
          value: typed,
          disabled: pending,
          onUpdate: (next) => DeleteVolumeMessage.UpdatedTyped({ typed: next }),
        }),
        problem === null ? null : ProblemBanner(h, { error: problem }),
      ],
      footer: (dialog) => [
        DialogCancel(h, dialog, { disabled: pending }),
        Button(h, {
          variant: "destructive",
          loading: pending,
          disabled: typed !== name || undecided,
          onPress: DeleteVolumeMessage.ClickedDelete(),
          children: [
            Icon(h, "trash"),
            deleteBackups ? `Delete ${name} and its backups` : `Delete ${name}`,
          ],
        }),
      ],
    });
  },
});
