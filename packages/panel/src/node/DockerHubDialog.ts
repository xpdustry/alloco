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
import { UpdateDockerHubCredential } from "./nodeCommands.ts";

type Credential = System.DockerHubCredential;

const MAX_USERNAME = 256;
const SPACE = /\s/u;

export const DOCKER_HUB_CHECK = { action: "node.settings.update", targets: {} } as const;

const Draft = Schema.Struct({ username: Schema.String, token: Schema.String });

const form = formDraft({
  nameOf: () => "The Docker Hub account",
  seed: ({ username }: Credential) => ({ username: username ?? "", token: "" }),
  words: { username: "the username", token: "the access token" },
});

const DockerHubDialogMessage = UiSchema.TaggedEnum({
  Opened: {},
  Typed: { draft: Draft },
  Submitted: {},
  SucceededSave: {},
  FailedSave: { problem: CodedProblem },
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
    edit: heldOf(System.DockerHubCredential, Draft),
    saving: Schema.Boolean,
    problem: Schema.NullOr(CodedProblem),
  }),
  message: Message,
  events: Closed,
  queries: { gates: { query: CheckAccess, args: () => ({ checks: [DOCKER_HUB_CHECK] }) } },
}).make({
  init: ({ props }) => ({ edit: form.start(props.credential), saving: false, problem: null }),
  onPropsChange: ({ open }, previous) => (open && !previous.open ? Message.Opened() : undefined),
  update: {
    Opened: ($) => $.set({ edit: form.start($.props.credential), saving: false, problem: null }),
    Typed: ($, { draft }) =>
      $.evolve({
        edit: { ...form.current($.model.edit, $.props.credential, $.model.saving), draft },
        problem: null,
      }),
    Submitted: ($) => {
      const edit = form.current($.model.edit, $.props.credential, $.model.saving);
      const { base, draft } = edit;
      if ($.model.saving || dockerHubProblem(draft, base) !== null) return $.model;
      const { username, token } = draft;
      return $.evolve({ edit: { ...edit, notice: null }, saving: true, problem: null }).run(
        UpdateDockerHubCredential.make({
          payload: {
            revision: base.revision,
            username: username.trim(),
            ...(Str.isEmpty(token) ? {} : { credential: token }),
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
      $.evolve({ edit: form.start($.props.credential), saving: false })
        .send(ToastProvider, notice("success", "Docker Hub account saved"))
        .emit(Closed.Closed()),
    FailedSave: ($, { problem }) => $.evolve({ saving: false, problem }),
    ClickedClose: ($) => $.evolve({ edit: form.start($.props.credential) }).emit(Closed.Closed()),
  },
  view: (h, { edit, saving, problem }) => {
    const { open, credential } = h.props;
    const { base, draft, notice: said } = form.current(edit, credential, saving);
    const { username, token } = draft;
    const stored = base.hasCredential;
    const blocked = dockerHubProblem(draft, base);
    return FormDialog(h, {
      key: "account",
      open,
      title: base.username === null ? "Add Docker Hub account" : "Edit Docker Hub account",
      submitLabel: "Save",
      saving,
      ready: blocked === null,
      blocked,
      gate: gateOf(h.queries.gates, DOCKER_HUB_CHECK),
      problem: openProblem(problem, said !== null),
      notice: said,
      on: {
        submit: Message.Submitted(),
        close: Message.ClickedClose(),
      },
      body: (dialog) => [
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
          onUpdate: (value) => Message.Typed({ draft: { ...draft, username: value } }),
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
          onEmit: { Updated: ({ value }) => Message.Typed({ draft: { ...draft, token: value } }) },
        }),
      ],
    });
  },
});
