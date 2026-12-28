import { System } from "@alloco/contract";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import { FormField } from "../ui/FormField.ts";
import { makeFormDialog } from "../ui/makeFormDialog.ts";
import { PasswordField } from "../ui/PasswordField.ts";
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

export const { definition: OffsiteBackupsDialog } = makeFormDialog({
  name: "OffsiteBackupsDialog",
  subject: System.NodeSettings,
  draft: Draft,
  nameOf: () => "The off-site bucket",
  seed: ({ systemBackupS3 }): Draft => ({ ...EMPTY, ...systemBackupS3 }),
  words: {
    endpoint: "the address",
    region: "the region",
    bucket: "the bucket",
    prefix: "the folder",
    accessKeyId: "the access key ID",
    secretAccessKey: "the secret access key",
  },
  title: ({ systemBackupS3 }) =>
    systemBackupS3 !== null ? "Edit off-site bucket" : "Add off-site bucket",
  submitLabel: "Save",
  startsReady: () => true,
  blockedBy: (draft, { systemBackupS3 }) => blockedBy(draft, systemBackupS3 !== null),
  showBlocked: true,
  submit: (draft, base) =>
    UpdateNodeSettings.make({
      payload: {
        revision: base.revision,
        systemBackupS3: {
          endpoint: draft.endpoint.trim(),
          region: draft.region.trim(),
          bucket: draft.bucket.trim(),
          prefix: draft.prefix.trim(),
          accessKeyId: draft.accessKeyId.trim(),
          ...(Str.isEmpty(draft.secretAccessKey) ? {} : { secretAccessKey: draft.secretAccessKey }),
        },
      },
    }),
  done: () => "Bucket saved. The first copy uploads now.",
  body: (h, { subject, draft, saving, dialog, patch }) => {
    const stored = subject.systemBackupS3 !== null;
    const typed = (field: keyof Draft) => (value: string) => patch({ [field]: value });
    return [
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
    ];
  },
});
