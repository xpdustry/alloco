import { Backups, Ids, Runtime } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { ChoiceField } from "../operations/ChoiceField.ts";
import { failureNotice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { SetVolumeBackupPolicy } from "./backupsApi.ts";

const NO_SCHEDULE = "";
const NOT_NEEDED = "not-needed";

const PolicyChoice = Schema.Union([
  Ids.BackupPolicyId,
  Schema.Literal(NO_SCHEDULE),
  Schema.Literal(NOT_NEEDED),
]);
type PolicyChoice = typeof PolicyChoice.Type;

const choiceOf = (volume: Runtime.Volume): PolicyChoice =>
  volume.backupPolicyId ?? (volume.backupsNotNeeded ? NOT_NEEDED : NO_SCHEDULE);

const policyIn = (choice: PolicyChoice) =>
  choice === NO_SCHEDULE || choice === NOT_NEEDED ? null : choice;

const VolumePolicyMessage = UiSchema.TaggedEnum({
  Picked: { choice: PolicyChoice },
  Settled: {},
  Failed: { problem: Problem },
});

export const VolumePolicyPicker = Html.component({
  name: "VolumePolicyPicker",
  props: Schema.Struct({
    volume: Runtime.Volume,
    policies: Schema.NullOr(Schema.Array(Backups.BackupPolicy)),
    failed: Schema.Boolean,
    allowed: Schema.Boolean,
  }),
  model: Schema.Struct({ saving: Schema.NullOr(PolicyChoice) }),
  message: VolumePolicyMessage,
}).make({
  init: () => ({ saving: null }),
  update: {
    Picked: ($, { choice }) =>
      $.model.saving !== null
        ? $.model
        : $.set({ saving: choice }).run(
            SetVolumeBackupPolicy.make({
              params: { volumeId: $.props.volume.id },
              payload: {
                backupPolicyId: policyIn(choice),
                backupsNotNeeded: choice === NOT_NEEDED,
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
    const choice = saving ?? choiceOf(volume);
    const current = policyIn(choice);
    const known = policies?.some(({ id }) => id === current) === true;
    return ChoiceField<typeof VolumePolicyMessage.Type, PolicyChoice>(h, {
      key: "policy",
      label: `Backup policy for ${volume.name}`,
      look: "row",
      disabled: !allowed || policies === null || saving !== null,
      value: choice,
      choices: [
        { value: NO_SCHEDULE, label: "No schedule" },
        { value: NOT_NEEDED, label: "Backups not needed" },
        ...(policies ?? []).map(({ id, name }) => ({ value: id, label: name })),
        ...(current === null || known
          ? []
          : [{ value: current, label: failed ? "Current policy" : "Loading…" }]),
      ],
      onPick: (picked) => VolumePolicyMessage.Picked({ choice: picked }),
    });
  },
});
