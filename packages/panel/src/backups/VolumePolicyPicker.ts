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

export const BackupChoice = Schema.Union([Ids.BackupPolicyId, Runtime.BackupsSkipped]);
export type BackupChoice = typeof BackupChoice.Type;
const PolicyChoice = Schema.Union([BackupChoice, Schema.Literal(NO_SCHEDULE)]);
type PolicyChoice = typeof PolicyChoice.Type;

const isSkipped = Schema.is(Runtime.BackupsSkipped);

export const SKIPPED_CHOICES = [
  { value: "not_needed", label: "Backups not needed" },
  { value: "elsewhere", label: "Backed up elsewhere" },
] as const;

const choiceOf = (volume: Runtime.Volume): PolicyChoice =>
  volume.backupPolicyId ?? volume.backupsSkipped ?? NO_SCHEDULE;

const policyIn = (choice: PolicyChoice) =>
  choice === NO_SCHEDULE || isSkipped(choice) ? null : choice;

export const backupSettingOf = (choice: PolicyChoice) => ({
  backupPolicyId: policyIn(choice),
  backupsSkipped: isSkipped(choice) ? choice : null,
});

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
                ...backupSettingOf(choice),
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
        ...SKIPPED_CHOICES,
        ...(policies ?? []).map(({ id, name }) => ({ value: id, label: name })),
        ...(current === null || known
          ? []
          : [{ value: current, label: failed ? "Current policy" : "Loading…" }]),
      ],
      onPick: (picked) => VolumePolicyMessage.Picked({ choice: picked }),
    });
  },
});
