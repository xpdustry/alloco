import { System } from "@alloco/contract";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import type { Html } from "effect/ui/html";

import { MIN_PASSWORD, typedUsernameProblem, usernameError } from "../access/accountRules.ts";
import { FormField } from "../ui/FormField.ts";
import { makeFormDialog } from "../ui/makeFormDialog.ts";
import { PasswordField } from "../ui/PasswordField.ts";
import { CreatePerson, ResetPassword } from "./nodeCommands.ts";

const NewPassword = <M>(
  h: Html.H<M>,
  options: {
    readonly label: string;
    readonly value: string;
    readonly disabled: boolean;
    readonly onUpdate: (value: string) => M;
  },
) => {
  const { label, value, disabled } = options;
  return PasswordField(h, {
    key: "password",
    props: {
      label,
      value,
      autocomplete: "new-password",
      strength: true,
      hint: `At least ${MIN_PASSWORD} characters. Share this password directly; it will not be shown again.`,
      error:
        Str.isNonEmpty(value) && value.length < MIN_PASSWORD
          ? `Must be at least ${MIN_PASSWORD} characters (${value.length} entered).`
          : null,
      disabled,
    },
    onEmit: { Updated: (event) => options.onUpdate(event.value) },
  });
};

export const { definition: CreatePersonDialog } = makeFormDialog({
  name: "CreatePersonDialog",
  subject: Schema.Struct({}),
  draft: Schema.Struct({ username: Schema.String, password: Schema.String }),
  title: "Add person",
  description:
    "Set an initial password for this account, or send an invite so they can choose their own.",
  submitLabel: "Add person",
  seed: () => ({ username: "", password: "" }),
  blockedBy: ({ username, password }) =>
    usernameError(username) ?? (password.length < MIN_PASSWORD ? "Password is too short." : null),
  submit: ({ username, password }) =>
    CreatePerson.make({ payload: { username: username.trim(), password } }),
  done: ({ username }) => `${username.trim()} added`,
  body: (h, { draft: { username, password }, saving, dialog, patch }) => [
    FormField(h, {
      key: "username",
      label: "Username",
      value: username,
      hint: "2 to 32 lowercase letters, numbers, dots, hyphens, or underscores. Must start with a letter or number.",
      error: typedUsernameProblem(username.trim()),
      disabled: saving,
      decorate: (input) => dialog.initialFocus(input),
      onUpdate: (value) => patch({ username: value }),
    }),
    NewPassword(h, {
      label: "Initial password",
      value: password,
      disabled: saving,
      onUpdate: (value) => patch({ password: value }),
    }),
  ],
});

export const { definition: ResetPasswordDialog } = makeFormDialog({
  name: "ResetPasswordDialog",
  subject: System.Person,
  draft: Schema.Struct({ password: Schema.String }),
  freshen: (base) => base,
  title: ({ username }) => `Reset ${username}'s password`,
  description: "Signs them out of all active sessions. Their agent tokens will continue working.",
  submitLabel: "Reset password",
  seed: () => ({ password: "" }),
  blockedBy: ({ password }) => (password.length < MIN_PASSWORD ? "Password is too short." : null),
  submit: ({ password }, { id }) =>
    ResetPassword.make({ params: { personId: id }, payload: { password } }),
  done: (_, { username }) => `Password reset for ${username}`,
  body: (h, { draft: { password }, saving, patch }) => [
    NewPassword(h, {
      label: "New password",
      value: password,
      disabled: saving,
      onUpdate: (value) => patch({ password: value }),
    }),
  ],
});
