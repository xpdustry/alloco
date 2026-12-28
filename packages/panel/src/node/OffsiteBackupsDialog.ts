import { System } from "@alloco/contract";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { gateOf } from "../account/shared/accessGates.ts";
import { FormDialog } from "../account/shared/FormDialog.ts";
import { PasswordField } from "../account/shared/PasswordField.ts";
import { CheckAccess } from "../api/sharedQueries.ts";
import { formDraft, heldOf, openProblem } from "../ui/formDraft.ts";
import { FormField } from "../ui/FormField.ts";
import { notice } from "../ui/notices.ts";
import { CodedProblem, codedProblemOf } from "../ui/problem.ts";
import { UpdateNodeSettings } from "./nodeCommands.ts";

export const OFFSITE_CHECK = { action: "node.settings.update", targets: {} } as const;

const Draft = Schema.Struct({
  endpoint: Schema.String,
  region: Schema.String,
  bucket: Schema.String,
  prefix: Schema.String,
  accessKeyId: Schema.String,
  secretAccessKey: Schema.String,
});
type Draft = typeof Draft.Type;

const EMPTY: Draft = {
  endpoint: "",
  region: "",
  bucket: "",
  prefix: "",
  accessKeyId: "",
  secretAccessKey: "",
};

const form = formDraft({
  nameOf: () => "The off-site bucket",
  seed: ({ systemBackupS3 }: System.NodeSettings): Draft => ({ ...EMPTY, ...systemBackupS3 }),
  words: {
    endpoint: "the address",
    region: "the region",
    bucket: "the bucket",
    prefix: "the folder",
    accessKeyId: "the access key ID",
    secretAccessKey: "the secret access key",
  },
});

const Message = UiSchema.TaggedEnum({
  Opened: {},
  Typed: { draft: Draft },
  Submitted: {},
  SucceededSave: {},
  FailedSave: { problem: CodedProblem },
  ClickedClose: {},
});

const Closed = UiSchema.TaggedEnum({ Closed: {} });

const REQUIRED = [
  ["endpoint", "Enter the S3 address."],
  ["region", "Enter the region."],
  ["bucket", "Enter the bucket name."],
  ["accessKeyId", "Enter the access key ID."],
] as const;

const blockedBy = (draft: Draft, stored: boolean) => {
  const missing = REQUIRED.find(([field]) => Str.isEmpty(draft[field].trim()));
  if (missing !== undefined) return missing[1];
  return !stored && Str.isEmpty(draft.secretAccessKey) ? "Enter the secret access key." : null;
};

export const OffsiteBackupsDialog = Html.component({
  name: "OffsiteBackupsDialog",
  props: Schema.Struct({ open: Schema.Boolean, settings: System.NodeSettings }),
  model: Schema.Struct({
    edit: heldOf(System.NodeSettings, Draft),
    saving: Schema.Boolean,
    problem: Schema.NullOr(CodedProblem),
  }),
  message: Message,
  events: Closed,
  queries: { gates: { query: CheckAccess, args: () => ({ checks: [OFFSITE_CHECK] }) } },
}).make({
  init: ({ props }) => ({ edit: form.start(props.settings), saving: false, problem: null }),
  onPropsChange: ({ open }, previous) => (open && !previous.open ? Message.Opened() : undefined),
  update: {
    Opened: ($) => $.set({ edit: form.start($.props.settings), saving: false, problem: null }),
    Typed: ($, { draft }) =>
      $.evolve({
        edit: { ...form.current($.model.edit, $.props.settings, $.model.saving), draft },
        problem: null,
      }),
    Submitted: ($) => {
      const edit = form.current($.model.edit, $.props.settings, $.model.saving);
      const { base, draft } = edit;
      if ($.model.saving || blockedBy(draft, base.systemBackupS3 !== null) !== null) return $.model;
      return $.evolve({ edit: { ...edit, notice: null }, saving: true, problem: null }).run(
        UpdateNodeSettings.make({
          payload: {
            revision: base.revision,
            systemBackupS3: {
              endpoint: draft.endpoint.trim(),
              region: draft.region.trim(),
              bucket: draft.bucket.trim(),
              prefix: draft.prefix.trim(),
              accessKeyId: draft.accessKeyId.trim(),
              ...(Str.isEmpty(draft.secretAccessKey)
                ? {}
                : { secretAccessKey: draft.secretAccessKey }),
            },
          },
        }).pipe(
          Command.match({
            onSuccess: () => Message.SucceededSave(),
            onFailure: (error) => Message.FailedSave({ problem: codedProblemOf(error) }),
          }),
        ),
      );
    },
    SucceededSave: ($) =>
      $.evolve({ edit: form.start($.props.settings), saving: false })
        .send(ToastProvider, notice("success", "Bucket saved. The first copy uploads now."))
        .emit(Closed.Closed()),
    FailedSave: ($, { problem }) => $.evolve({ saving: false, problem }),
    ClickedClose: ($) => $.evolve({ edit: form.start($.props.settings) }).emit(Closed.Closed()),
  },
  view: (h, { edit, saving, problem }) => {
    const { open, settings } = h.props;
    const { base, draft, notice: said } = form.current(edit, settings, saving);
    const stored = base.systemBackupS3 !== null;
    const blocked = blockedBy(draft, stored);
    const typed = (field: keyof Draft) => (value: string) =>
      Message.Typed({ draft: { ...draft, [field]: value } });
    return FormDialog(h, {
      key: "offsite",
      open,
      title: stored ? "Edit off-site bucket" : "Add off-site bucket",
      submitLabel: "Save",
      saving,
      ready: blocked === null,
      blocked,
      gate: gateOf(h.queries.gates, OFFSITE_CHECK),
      problem: openProblem(problem, said !== null),
      notice: said,
      on: { submit: Message.Submitted(), close: Message.ClickedClose() },
      body: (dialog) => [
        FormField(h, {
          key: "endpoint",
          label: "S3 address",
          placeholder: "https://s3.example.com",
          value: draft.endpoint,
          inputMode: "url",
          mono: true,
          disabled: saving,
          decorate: (input) => dialog.initialFocus(input),
          onUpdate: typed("endpoint"),
        }),
        h.div.class("grid gap-4 sm:grid-cols-2").children(
          FormField(h, {
            key: "bucket",
            label: "Bucket",
            value: draft.bucket,
            mono: true,
            disabled: saving,
            onUpdate: typed("bucket"),
          }),
          FormField(h, {
            key: "region",
            label: "Region",
            placeholder: "us-east-1",
            value: draft.region,
            mono: true,
            disabled: saving,
            onUpdate: typed("region"),
          }),
        ),
        FormField(h, {
          key: "prefix",
          label: "Folder (optional)",
          hint: "The installation ID is added below it, so several nodes can share one bucket.",
          value: draft.prefix,
          mono: true,
          disabled: saving,
          onUpdate: typed("prefix"),
        }),
        FormField(h, {
          key: "access-key-id",
          label: "Access key ID",
          value: draft.accessKeyId,
          mono: true,
          disabled: saving,
          onUpdate: typed("accessKeyId"),
        }),
        PasswordField(h, {
          key: "secret-access-key",
          props: {
            label: stored ? "New secret access key" : "Secret access key",
            subject: "secret access key",
            value: draft.secretAccessKey,
            autocomplete: "off",
            hint: stored
              ? "Leave blank to keep the current key."
              : "Stored encrypted on the node and never shown again.",
            disabled: saving,
          },
          onEmit: { Updated: ({ value }) => typed("secretAccessKey")(value) },
        }),
      ],
    });
  },
});
