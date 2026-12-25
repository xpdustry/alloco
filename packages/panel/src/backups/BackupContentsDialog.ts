import { Runtime } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { ConfirmDialog } from "../ui/ConfirmDialog.ts";
import { notice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { SetVolumeBackupPolicy } from "./backupsApi.ts";

const BackupContentsMessage = UiSchema.TaggedEnum({
  Confirmed: {},
  Succeeded: {},
  Failed: { problem: Problem },
  ClickedClose: {},
});

export const BackupContentsDialog = Html.component({
  name: "BackupContentsDialog",
  props: Schema.Struct({ open: Schema.Boolean, volume: Runtime.Volume }),
  model: Schema.Struct({ busy: Schema.Boolean, problem: Schema.NullOr(Problem) }),
  message: BackupContentsMessage,
  events: UiSchema.TaggedEnum({ Closed: {} }),
}).make({
  init: () => ({ busy: false, problem: null }),
  update: ($, message) =>
    BackupContentsMessage.match(message, {
      Confirmed: () => {
        const { volume } = $.props;
        return $.model.busy
          ? $.model
          : $.evolve({ busy: true, problem: null }).run(
              SetVolumeBackupPolicy.make({
                params: { volumeId: volume.id },
                payload: {
                  backupPolicyId: volume.backupPolicyId,
                  includeManagedFiles: true,
                  revision: volume.revision,
                },
              }).pipe(
                Command.match({
                  onSuccess: () => BackupContentsMessage.Succeeded(),
                  onFailure: (error) => BackupContentsMessage.Failed({ problem: problemOf(error) }),
                }),
              ),
            );
      },
      Succeeded: () =>
        $.evolve({ busy: false })
          .emit({ _tag: "Closed" })
          .send(ToastProvider, notice("success", "Backup settings saved")),
      Failed: ({ problem }) => $.evolve({ busy: false, problem }),
      ClickedClose: () => $.evolve({ problem: null }).emit({ _tag: "Closed" }),
    }),
  view: (h, { busy, problem }) => {
    const { open, volume } = h.props;
    return ConfirmDialog(h, {
      key: "confirm",
      props: {
        open,
        title: "Include managed files in backups?",
        description: `Backups of ${volume.name} will include managed files, which can contain secret values. Anyone who can download a backup can read those values.${
          volume.shareGroupGid === null
            ? ""
            : " Servers sharing this volume can read the managed files stored in it, secrets included."
        } Turning this off later does not change existing backups.`,
        confirmLabel: "Include managed files",
        pending: busy,
        problem,
      },
      onEmit: {
        Confirmed: () => BackupContentsMessage.Confirmed(),
        Closed: () => BackupContentsMessage.ClickedClose(),
      },
    });
  },
});
