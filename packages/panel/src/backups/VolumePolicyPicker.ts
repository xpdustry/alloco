import { Backups, Ids, Runtime } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { ChoiceField } from "../operations/ChoiceField.ts";
import { failureNotice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { SetVolumeBackupPolicy } from "./backupsApi.ts";

const VolumePolicyMessage = UiSchema.TaggedEnum({
  Picked: { policyId: Schema.NullOr(Ids.BackupPolicyId) },
  Settled: {},
  Failed: { problem: Problem },
});

const Saving = Schema.Struct({ policyId: Schema.NullOr(Ids.BackupPolicyId) });

export const VolumePolicyPicker = Html.component({
  name: "VolumePolicyPicker",
  props: Schema.Struct({
    volume: Runtime.Volume,
    policies: Schema.NullOr(Schema.Array(Backups.BackupPolicy)),
    failed: Schema.Boolean,
    allowed: Schema.Boolean,
  }),
  model: Schema.Struct({ saving: Schema.NullOr(Saving) }),
  message: VolumePolicyMessage,
}).make({
  init: () => ({ saving: null }),
  update: {
    Picked: ($, { policyId }) =>
      $.model.saving !== null
        ? $.model
        : $.set({ saving: { policyId } }).run(
            SetVolumeBackupPolicy.make({
              params: { volumeId: $.props.volume.id },
              payload: {
                backupPolicyId: policyId,
                includeManagedFiles: $.props.volume.includeManagedFiles,
                revision: $.props.volume.revision,
              },
            }).pipe(
              Command.match({
                onSuccess: () => VolumePolicyMessage.Settled(),
                onFailure: (error) => VolumePolicyMessage.Failed({ problem: problemOf(error) }),
              }),
            ),
          ),
    Settled: ($) => $.set({ saving: null }),
    Failed: ($, { problem }) =>
      $.set({ saving: null }).send(
        ToastProvider,
        failureNotice(`Could not change the backup policy of ${$.props.volume.name}`, problem),
      ),
  },
  view: (h, { saving }) => {
    const { volume, policies, failed, allowed } = h.props;
    const current = saving === null ? volume.backupPolicyId : saving.policyId;
    const known = policies?.some(({ id }) => id === current) === true;
    return ChoiceField<typeof VolumePolicyMessage.Type, Ids.BackupPolicyId | "">(h, {
      key: "policy",
      label: `Backup policy for ${volume.name}`,
      look: "row",
      disabled: !allowed || policies === null || saving !== null,
      value: current ?? "",
      choices: [
        { value: "", label: "No schedule" },
        ...(policies ?? []).map(({ id, name }) => ({ value: id, label: name })),
        ...(current === null || known
          ? []
          : [{ value: current, label: failed ? "Current policy" : "Loading…" }]),
      ],
      onPick: (id) => VolumePolicyMessage.Picked({ policyId: id === "" ? null : id }),
    });
  },
});
