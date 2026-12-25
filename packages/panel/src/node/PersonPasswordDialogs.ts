import { System } from "@alloco/contract";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import {
  MIN_PASSWORD,
  typedUsernameProblem,
  usernameError,
} from "../account/shared/accountRules.ts";
import { FormDialog } from "../account/shared/FormDialog.ts";
import { PasswordField } from "../account/shared/PasswordField.ts";
import { FormField } from "../ui/FormField.ts";
import { notice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { CreatePerson, ResetPassword } from "./nodeCommands.ts";

const Closed = UiSchema.TaggedEnum({ Closed: {} });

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

const CreatePersonMessage = UiSchema.TaggedEnum({
  Opened: {},
  UpdatedUsername: { username: Schema.String },
  UpdatedPassword: { password: Schema.String },
  Submitted: {},
  SucceededCreate: { username: Schema.String },
  FailedCreate: { problem: Problem },
  ClickedClose: {},
});

const NO_PERSON = { username: "", password: "", saving: false, problem: null };

export const CreatePersonDialog = Html.component({
  name: "CreatePersonDialog",
  props: Schema.Struct({ open: Schema.Boolean }),
  model: Schema.Struct({
    username: Schema.String,
    password: Schema.String,
    saving: Schema.Boolean,
    problem: Schema.NullOr(Problem),
  }),
  message: CreatePersonMessage,
  events: Closed,
}).make({
  init: () => NO_PERSON,
  onPropsChange: ({ open }, previous) =>
    open && !previous.open ? CreatePersonMessage.Opened() : undefined,
  update: {
    Opened: ($) => $.set(NO_PERSON),
    UpdatedUsername: ($, { username }) => $.evolve({ username, problem: null }),
    UpdatedPassword: ($, { password }) => $.evolve({ password, problem: null }),
    Submitted: ($) => {
      const { password, saving } = $.model;
      const username = $.model.username.trim();
      if (saving || usernameError(username) !== null || password.length < MIN_PASSWORD)
        return $.model;
      return $.evolve({ saving: true, problem: null }).run(
        CreatePerson.make({ payload: { username, password } }).pipe(
          Command.match({
            onSuccess: () => CreatePersonMessage.SucceededCreate({ username }),
            onFailure: (error) => CreatePersonMessage.FailedCreate({ problem: problemOf(error) }),
          }),
        ),
      );
    },
    SucceededCreate: ($, { username }) =>
      $.set(NO_PERSON)
        .send(ToastProvider, notice("success", `${username} added`))
        .emit(Closed.Closed()),
    FailedCreate: ($, { problem }) => $.evolve({ saving: false, problem }),
    ClickedClose: ($) => $.set(NO_PERSON).emit(Closed.Closed()),
  },
  view: (h, { username, password, saving, problem }) =>
    FormDialog(h, {
      key: "create",
      open: h.props.open,
      title: "Add person",
      description:
        "Set an initial password for this account, or send an invite so they can choose their own.",
      submitLabel: "Add person",
      saving,
      ready: usernameError(username) === null && password.length >= MIN_PASSWORD,
      problem,
      on: {
        submit: CreatePersonMessage.Submitted(),
        close: CreatePersonMessage.ClickedClose(),
      },
      body: (dialog) => [
        FormField(h, {
          key: "username",
          label: "Username",
          value: username,
          hint: "2 to 32 lowercase letters, numbers, dots, hyphens, or underscores. Must start with a letter or number.",
          error: typedUsernameProblem(username.trim()),
          disabled: saving,
          decorate: (input) => dialog.initialFocus(input),
          onUpdate: (value) => CreatePersonMessage.UpdatedUsername({ username: value }),
        }),
        NewPassword(h, {
          label: "Initial password",
          value: password,
          disabled: saving,
          onUpdate: (value) => CreatePersonMessage.UpdatedPassword({ password: value }),
        }),
      ],
    }),
});

const ResetPasswordMessage = UiSchema.TaggedEnum({
  Opened: { person: System.Person },
  UpdatedPassword: { password: Schema.String },
  Submitted: {},
  SucceededReset: {},
  FailedReset: { problem: Problem },
  ClickedClose: {},
});

const NO_RESET = { password: "", saving: false, problem: null };

export const ResetPasswordDialog = Html.component({
  name: "ResetPasswordDialog",
  props: Schema.Struct({ person: Schema.NullOr(System.Person) }),
  model: Schema.Struct({
    person: Schema.NullOr(System.Person),
    password: Schema.String,
    saving: Schema.Boolean,
    problem: Schema.NullOr(Problem),
  }),
  message: ResetPasswordMessage,
  events: Closed,
}).make({
  init: () => ({ person: null, ...NO_RESET }),
  onPropsChange: ({ person }, previous) =>
    person !== null && previous.person === null
      ? ResetPasswordMessage.Opened({ person })
      : undefined,
  update: {
    Opened: ($, { person }) => $.set({ person, ...NO_RESET }),
    UpdatedPassword: ($, { password }) => $.evolve({ password, problem: null }),
    Submitted: ($) => {
      const { person, password, saving } = $.model;
      if (saving || person === null || password.length < MIN_PASSWORD) return $.model;
      return $.evolve({ saving: true, problem: null }).run(
        ResetPassword.make({ params: { personId: person.id }, payload: { password } }).pipe(
          Command.match({
            onSuccess: () => ResetPasswordMessage.SucceededReset(),
            onFailure: (error) => ResetPasswordMessage.FailedReset({ problem: problemOf(error) }),
          }),
        ),
      );
    },
    SucceededReset: ($) =>
      $.evolve(NO_RESET)
        .send(
          ToastProvider,
          notice("success", `Password reset for ${$.model.person?.username ?? "this person"}`),
        )
        .emit(Closed.Closed()),
    FailedReset: ($, { problem }) => $.evolve({ saving: false, problem }),
    ClickedClose: ($) => $.evolve(NO_RESET).emit(Closed.Closed()),
  },
  view: (h, { person, password, saving, problem }) =>
    FormDialog(h, {
      key: "reset",
      open: h.props.person !== null,
      title: `Reset ${person?.username ?? "this person"}'s password`,
      description:
        "Signs them out of all active sessions. Their agent tokens will continue working.",
      submitLabel: "Reset password",
      saving,
      ready: password.length >= MIN_PASSWORD,
      problem,
      on: {
        submit: ResetPasswordMessage.Submitted(),
        close: ResetPasswordMessage.ClickedClose(),
      },
      body: () => [
        NewPassword(h, {
          label: "New password",
          value: password,
          disabled: saving,
          onUpdate: (value) => ResetPasswordMessage.UpdatedPassword({ password: value }),
        }),
      ],
    }),
});
