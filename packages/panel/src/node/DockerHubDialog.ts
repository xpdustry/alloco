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
import { UpdateDockerHubCredential } from "./nodeCommands.ts";

type Credential = System.DockerHubCredential;

const MAX_USERNAME = 256;
const SPACE = /\s/u;

export const DOCKER_HUB_CHECK = { action: "node.settings.update", targets: {} } as const;

const DockerHubDialogMessage = UiSchema.TaggedEnum({
  Opened: { credential: System.DockerHubCredential },
  UpdatedUsername: { username: Schema.String },
  UpdatedToken: { token: Schema.String },
  Submitted: {},
  SucceededSave: {},
  FailedSave: { problem: Problem },
  ClickedClose: {},
});
const Message = DockerHubDialogMessage;

const Closed = UiSchema.TaggedEnum({ Closed: {} });

const usernameProblem = (username: string) =>
  SPACE.test(username.trim()) ? "The username cannot contain spaces." : null;

const tokenProblem = (token: string) =>
  SPACE.test(token) ? "The access token cannot contain spaces." : null;

const dockerHubProblem = (
  { username, token }: { readonly username: string; readonly token: string },
  credential: Credential,
) => {
  const spaces = usernameProblem(username) ?? tokenProblem(token);
  if (spaces !== null) return spaces;
  if (Str.isEmpty(username.trim())) return "Enter the Docker Hub username.";
  if (!credential.hasCredential && Str.isEmpty(token)) return "Enter an access token.";
  return username.trim() === credential.username && Str.isEmpty(token)
    ? "Nothing changed yet."
    : null;
};

export const DockerHubDialog = Html.component({
  name: "DockerHubDialog",
  props: Schema.Struct({ open: Schema.Boolean, credential: System.DockerHubCredential }),
  model: Schema.Struct({
    base: Schema.NullOr(System.DockerHubCredential),
    username: Schema.String,
    token: Schema.String,
    saving: Schema.Boolean,
    problem: Schema.NullOr(Problem),
  }),
  message: Message,
  events: Closed,
  queries: { gates: { query: CheckAccess, args: () => ({ checks: [DOCKER_HUB_CHECK] }) } },
}).make({
  init: () => ({
    base: null,
    username: "",
    token: "",
    saving: false,
    problem: null,
  }),
  onPropsChange: ({ open, credential }, previous) =>
    open && !previous.open ? Message.Opened({ credential }) : undefined,
  update: {
    Opened: ($, { credential }) =>
      $.set({
        base: credential,
        username: credential.username ?? "",
        token: "",
        saving: false,
        problem: null,
      }),
    UpdatedUsername: ($, { username }) => $.evolve({ username, problem: null }),
    UpdatedToken: ($, { token }) => $.evolve({ token, problem: null }),
    Submitted: ($) => {
      const { base, username, token, saving } = $.model;
      if (
        saving ||
        base === null ||
        base.revision !== $.props.credential.revision ||
        dockerHubProblem({ username, token }, base) !== null
      )
        return $.model;
      return $.evolve({ saving: true, problem: null }).run(
        UpdateDockerHubCredential.make({
          payload: {
            revision: base.revision,
            username: username.trim(),
            ...(Str.isEmpty(token) ? {} : { credential: token }),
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
      $.evolve({ saving: false, token: "" })
        .send(ToastProvider, notice("success", "Docker Hub account saved"))
        .emit(Closed.Closed()),
    FailedSave: ($, { problem }) => $.evolve({ saving: false, problem }),
    ClickedClose: ($) => $.evolve({ token: "" }).emit(Closed.Closed()),
  },
  view: (h, { base, username, token, saving, problem }) => {
    const { open, credential } = h.props;
    const stored = base?.hasCredential === true;
    const blocked = base === null ? null : dockerHubProblem({ username, token }, base);
    const moved = open && base !== null && base.revision !== credential.revision;
    return FormDialog(h, {
      key: "account",
      open,
      title: base?.username == null ? "Add Docker Hub account" : "Edit Docker Hub account",
      submitLabel: "Save",
      saving,
      ready: base !== null && blocked === null && !moved,
      blocked,
      gate: gateOf(h.queries.gates, DOCKER_HUB_CHECK),
      problem,
      on: {
        submit: Message.Submitted(),
        close: Message.ClickedClose(),
      },
      body: (dialog) => [
        moved && !saving
          ? Callout(h, {
              tone: "warning",
              title: "This account changed while you were editing",
              children: ["Load the current one to continue. What you typed here is lost."],
              actions: [
                Button(h, {
                  size: "sm",
                  onPress: Message.Opened({ credential }),
                  children: ["Load current"],
                }),
              ],
            })
          : null,
        FormField(h, {
          key: "username",
          label: "Username",
          hint: "The account this token belongs to.",
          value: username,
          error: usernameProblem(username),
          mono: true,
          maxLength: MAX_USERNAME,
          disabled: saving,
          decorate: (input) => dialog.initialFocus(input),
          onUpdate: (value) => Message.UpdatedUsername({ username: value }),
        }),
        PasswordField(h, {
          key: "token",
          props: {
            label: stored ? "New access token" : "Access token",
            subject: "access token",
            value: token,
            autocomplete: "off",
            hint: stored
              ? "Leave blank to keep the current token."
              : "A read-only Docker Hub access token. Stored encrypted on the node, sent to Docker only with each pull, and never shown again.",
            error: tokenProblem(token),
            disabled: saving,
          },
          onEmit: { Updated: ({ value }) => Message.UpdatedToken({ token: value }) },
        }),
      ],
    });
  },
});
