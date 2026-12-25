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
import { Button } from "../ui/Button.ts";
import { Callout } from "../ui/Callout.ts";
import { FormField } from "../ui/FormField.ts";
import { notice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { SelectField } from "../ui/SelectField.ts";
import { UpdateNodeSettings } from "./nodeCommands.ts";

export const OFFSITE_CHECK = { action: "node.settings.update", targets: {} } as const;

const Draft = Schema.Struct({
  endpoint: Schema.String,
  region: Schema.String,
  bucket: Schema.String,
  prefix: Schema.String,
  addressing: System.SystemBackupS3.fields.addressing,
  accessKeyId: Schema.String,
  secretAccessKey: Schema.String,
});
type Draft = typeof Draft.Type;

const EMPTY: Draft = {
  endpoint: "",
  region: "",
  bucket: "",
  prefix: "",
  addressing: "path",
  accessKeyId: "",
  secretAccessKey: "",
};

const Message = UiSchema.TaggedEnum({
  Opened: { settings: System.NodeSettings },
  Typed: {
    field: Schema.Literals([
      "endpoint",
      "region",
      "bucket",
      "prefix",
      "accessKeyId",
      "secretAccessKey",
    ]),
    value: Schema.String,
  },
  PickedAddressing: { value: Schema.String },
  Submitted: {},
  SucceededSave: {},
  FailedSave: { problem: Problem },
  ClickedClose: {},
});

const Closed = UiSchema.TaggedEnum({ Closed: {} });

const isAddressing = Schema.is(System.SystemBackupS3.fields.addressing);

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
    base: Schema.NullOr(System.NodeSettings),
    draft: Draft,
    saving: Schema.Boolean,
    problem: Schema.NullOr(Problem),
  }),
  message: Message,
  events: Closed,
  queries: { gates: { query: CheckAccess, args: () => ({ checks: [OFFSITE_CHECK] }) } },
}).make({
  init: () => ({ base: null, draft: EMPTY, saving: false, problem: null }),
  onPropsChange: ({ open, settings }, previous) =>
    open && !previous.open ? Message.Opened({ settings }) : undefined,
  update: {
    Opened: ($, { settings }) =>
      $.set({
        base: settings,
        draft: { ...EMPTY, ...settings.systemBackupS3 },
        saving: false,
        problem: null,
      }),
    Typed: ($, { field, value }) =>
      $.evolve({ draft: (draft) => ({ ...draft, [field]: value }), problem: null }),
    PickedAddressing: ($, { value }) =>
      isAddressing(value)
        ? $.evolve({ draft: (draft) => ({ ...draft, addressing: value }), problem: null })
        : $.model,
    Submitted: ($) => {
      const { base, draft, saving } = $.model;
      if (saving || base === null || blockedBy(draft, base.systemBackupS3 !== null) !== null)
        return $.model;
      return $.evolve({ saving: true, problem: null }).run(
        UpdateNodeSettings.make({
          payload: {
            revision: base.revision,
            systemBackupS3: {
              endpoint: draft.endpoint.trim(),
              region: draft.region.trim(),
              bucket: draft.bucket.trim(),
              prefix: draft.prefix.trim(),
              addressing: draft.addressing,
              accessKeyId: draft.accessKeyId.trim(),
              ...(Str.isEmpty(draft.secretAccessKey)
                ? {}
                : { secretAccessKey: draft.secretAccessKey }),
            },
          },
        }).pipe(
          Command.match({
            onSuccess: () => Message.SucceededSave(),
            onFailure: (error) => Message.FailedSave({ problem: problemOf(error) }),
          }),
        ),
      );
    },
    SucceededSave: ($) =>
      $.evolve({ saving: false, draft: EMPTY })
        .send(ToastProvider, notice("success", "Bucket saved. The first copy uploads now."))
        .emit(Closed.Closed()),
    FailedSave: ($, { problem }) => $.evolve({ saving: false, problem }),
    ClickedClose: ($) => $.evolve({ draft: EMPTY }).emit(Closed.Closed()),
  },
  view: (h, { base, draft, saving, problem }) => {
    const { open, settings } = h.props;
    const stored = base !== null && base.systemBackupS3 !== null;
    const blocked = base === null ? null : blockedBy(draft, stored);
    const moved = open && base !== null && base.revision !== settings.revision;
    const typed = (field: Exclude<keyof Draft, "addressing">) => (value: string) =>
      Message.Typed({ field, value });
    return FormDialog(h, {
      key: "offsite",
      open,
      title: stored ? "Edit off-site bucket" : "Add off-site bucket",
      submitLabel: "Save",
      saving,
      ready: base !== null && blocked === null && !moved,
      blocked,
      gate: gateOf(h.queries.gates, OFFSITE_CHECK),
      problem,
      on: { submit: Message.Submitted(), close: Message.ClickedClose() },
      body: (dialog) => [
        moved && !saving
          ? Callout(h, {
              tone: "warning",
              title: "The node settings changed while you were editing",
              children: ["Load the current ones to continue. What you typed here is lost."],
              actions: [
                Button(h, {
                  size: "sm",
                  onPress: Message.Opened({ settings }),
                  children: ["Load current"],
                }),
              ],
            })
          : null,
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
        SelectField(h, {
          key: "addressing",
          props: {
            label: "URL style",
            options: [
              { value: "path", label: "Path (address/bucket)" },
              { value: "virtual", label: "Virtual host (bucket.address)" },
            ],
            value: draft.addressing,
            disabled: saving,
          },
          onEmit: { Picked: ({ value }) => Message.PickedAddressing({ value }) },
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
