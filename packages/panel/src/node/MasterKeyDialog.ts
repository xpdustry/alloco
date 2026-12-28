import { type Access, System } from "@alloco/contract";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { gateOf } from "../account/shared/accessGates.ts";
import { FormDialog } from "../account/shared/FormDialog.ts";
import { PasswordField } from "../account/shared/PasswordField.ts";
import { CheckAccess } from "../api/sharedQueries.ts";
import { SaveTextFile } from "../browser/saveTextFile.ts";
import { Button } from "../ui/Button.ts";
import { CopyValue } from "../ui/CopyValue.ts";
import { Icon } from "../ui/Icons.ts";
import { notice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { ConfirmMasterKey, ExportMasterKey } from "./nodeCommands.ts";

export const MASTER_KEY_CHECK: Access.Check = { action: "masterKey.manage", targets: {} };

export const FINGERPRINT_HINT = "Identifies the key without revealing it. It is not the key.";

const Closed = UiSchema.TaggedEnum({ Closed: {} });

const MasterKeyMessage = UiSchema.TaggedEnum({
  Opened: {},
  UpdatedPassword: { password: Schema.String },
  Submitted: {},
  SucceededExport: { exported: System.MasterKey },
  SucceededConfirm: {},
  Failed: { problem: Problem },
  ClickedDownload: {},
  ClickedClose: {},
});
const Message = MasterKeyMessage;
type Message = typeof Message.Type;

const EMPTY = { password: "", exported: null, saving: false, problem: null };

const Value = (
  h: Html.H<Message>,
  options: {
    readonly label: string;
    readonly text: string;
    readonly what: string;
    readonly hint?: string;
  },
) =>
  h.div.class("flex min-w-0 flex-col gap-1.5").children(
    h.span.class("text-xs font-medium text-muted-foreground").children(options.label),
    CopyValue(h, {
      key: options.what,
      props: { text: options.text, what: options.what, long: "frame" },
    }),
    options.hint === undefined
      ? null
      : h.span.class("text-xs text-muted-foreground").children(options.hint),
  );

/** Asks for the password, then shows the key until it is said to be saved. */
export const MasterKeyDialog = Html.component({
  name: "MasterKeyDialog",
  props: Schema.Struct({ open: Schema.Boolean }),
  model: Schema.Struct({
    password: Schema.String,
    exported: Schema.NullOr(System.MasterKey),
    saving: Schema.Boolean,
    problem: Schema.NullOr(Problem),
  }),
  message: Message,
  events: Closed,
  queries: {
    gates: {
      query: CheckAccess,
      args: ({ props }) => (props.open ? { checks: [MASTER_KEY_CHECK] } : undefined),
    },
  },
}).make({
  init: () => EMPTY,
  onPropsChange: ({ open }, previous) => (open && !previous.open ? Message.Opened() : undefined),
  update: {
    Opened: ($) => $.set(EMPTY),
    UpdatedPassword: ($, { password }) => $.evolve({ password, problem: null }),
    Submitted: ($) => {
      const { password, exported, saving } = $.model;
      if (saving) return $.model;
      if (exported !== null) {
        return $.evolve({ saving: true, problem: null }).run(
          ConfirmMasterKey.make({ payload: { fingerprint: exported.fingerprint } }).pipe(
            Command.match({
              onSuccess: () => Message.SucceededConfirm(),
              onFailure: (error) => Message.Failed({ problem: problemOf(error) }),
            }),
          ),
        );
      }
      if (Str.isEmpty(password)) return $.model;
      return $.evolve({ saving: true, problem: null }).run(
        ExportMasterKey.make({ payload: { password } }).pipe(
          Command.match({
            onSuccess: (exported) => Message.SucceededExport({ exported }),
            onFailure: (error) => Message.Failed({ problem: problemOf(error) }),
          }),
        ),
      );
    },
    SucceededExport: ($, { exported }) => $.set({ ...EMPTY, exported }),
    SucceededConfirm: ($) =>
      $.set(EMPTY)
        .send(ToastProvider, notice("success", "Master key marked as saved"))
        .emit(Closed.Closed()),
    Failed: ($, { problem }) => $.evolve({ saving: false, problem }),
    ClickedDownload: ($) => {
      const { exported } = $.model;
      return exported === null
        ? $.model
        : $.run(
            SaveTextFile.make({
              name: `${exported.installationId}-master.key`,
              text: Redacted.make(`${exported.key}\n`),
            }).pipe(Command.asNoop),
          );
    },
    ClickedClose: ($) => $.set(EMPTY).emit(Closed.Closed()),
  },
  view: (h, { password, exported, saving, problem }) =>
    FormDialog(h, {
      key: "master-key",
      open: h.props.open,
      title: "Save the master key",
      description:
        exported === null
          ? "Enter your password to show the key. Anyone with it and a database backup can read every secret on this node."
          : "Copy all three into one entry of your password manager. The key never changes, so once is enough.",
      submitLabel: exported === null ? "Show key" : "I saved it",
      saving,
      ready: exported !== null || Str.isNonEmpty(password),
      gate: gateOf(h.queries.gates, MASTER_KEY_CHECK),
      problem,
      on: { submit: Message.Submitted(), close: Message.ClickedClose() },
      body: () =>
        exported === null
          ? [
              PasswordField(h, {
                key: "password",
                props: {
                  label: "Your password",
                  value: password,
                  autocomplete: "current-password",
                  autofocus: true,
                  disabled: saving,
                },
                onEmit: { Updated: ({ value }) => Message.UpdatedPassword({ password: value }) },
              }),
            ]
          : [
              Value(h, { label: "master.key", text: exported.key, what: "Master key" }),
              Value(h, {
                label: "Fingerprint",
                text: exported.fingerprint,
                what: "Fingerprint",
                hint: FINGERPRINT_HINT,
              }),
              Value(h, {
                label: "Installation ID",
                text: exported.installationId,
                what: "Installation ID",
              }),
              h.div.children(
                Button(h, {
                  onPress: Message.ClickedDownload(),
                  children: [Icon(h, "download"), "Download master.key"],
                }),
              ),
            ],
    }),
});

const VerifyMessage = UiSchema.TaggedEnum({
  Opened: {},
  UpdatedKey: { key: Schema.String },
  Submitted: {},
  Succeeded: {},
  Failed: { problem: Problem },
  ClickedClose: {},
});

const UNTYPED = { key: "", saving: false, problem: null };

export const VerifyMasterKeyDialog = Html.component({
  name: "VerifyMasterKeyDialog",
  props: Schema.Struct({ open: Schema.Boolean }),
  model: Schema.Struct({
    key: Schema.String,
    saving: Schema.Boolean,
    problem: Schema.NullOr(Problem),
  }),
  message: VerifyMessage,
  events: Closed,
}).make({
  init: () => UNTYPED,
  onPropsChange: ({ open }, previous) =>
    open && !previous.open ? VerifyMessage.Opened() : undefined,
  update: {
    Opened: ($) => $.set(UNTYPED),
    UpdatedKey: ($, { key }) => $.evolve({ key, problem: null }),
    Submitted: ($) => {
      const { key, saving } = $.model;
      return saving || Str.isEmpty(key.trim())
        ? $.model
        : $.evolve({ saving: true, problem: null }).run(
            ConfirmMasterKey.make({ payload: { key } }).pipe(
              Command.match({
                onSuccess: () => VerifyMessage.Succeeded(),
                onFailure: (error) => VerifyMessage.Failed({ problem: problemOf(error) }),
              }),
            ),
          );
    },
    Succeeded: ($) =>
      $.set(UNTYPED)
        .send(ToastProvider, notice("success", "Your saved key matches this node"))
        .emit(Closed.Closed()),
    Failed: ($, { problem }) => $.evolve({ saving: false, problem }),
    ClickedClose: ($) => $.set(UNTYPED).emit(Closed.Closed()),
  },
  view: (h, { key, saving, problem }) =>
    FormDialog(h, {
      key: "verify",
      open: h.props.open,
      title: "Check a saved master key",
      description:
        "Paste the key from your password manager to check that it belongs to this node.",
      submitLabel: "Check key",
      saving,
      ready: Str.isNonEmpty(key.trim()),
      problem,
      on: { submit: VerifyMessage.Submitted(), close: VerifyMessage.ClickedClose() },
      body: () => [
        PasswordField(h, {
          key: "key",
          props: {
            label: "Saved master key",
            subject: "master key",
            value: key,
            autocomplete: "off",
            mono: true,
            autofocus: true,
            disabled: saving,
          },
          onEmit: { Updated: ({ value }) => VerifyMessage.UpdatedKey({ key: value }) },
        }),
      ],
    }),
});
