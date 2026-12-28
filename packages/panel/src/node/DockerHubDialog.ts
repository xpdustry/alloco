import { System } from "@alloco/contract";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import { FormField } from "../ui/FormField.ts";
import { makeFormDialog } from "../ui/makeFormDialog.ts";
import { PasswordField } from "../ui/PasswordField.ts";
import { UpdateDockerHubCredential } from "./nodeCommands.ts";

type Credential = System.DockerHubCredential;

const MAX_USERNAME = 256;
const SPACE = /\s/u;

export const DOCKER_HUB_CHECK = { action: "node.settings.update", targets: {} } as const;

const Draft = Schema.Struct({ username: Schema.String, token: Schema.String });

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

export const { definition: DockerHubDialog } = makeFormDialog({
  name: "DockerHubDialog",
  subject: System.DockerHubCredential,
  draft: Draft,
  nameOf: () => "The Docker Hub account",
  seed: ({ username }) => ({ username: username ?? "", token: "" }),
  words: { username: "the username", token: "the access token" },
  title: ({ username }) =>
    username === null ? "Add Docker Hub account" : "Edit Docker Hub account",
  submitLabel: "Save",
  startsReady: () => true,
  blockedBy: dockerHubProblem,
  showBlocked: true,
  submit: ({ username, token }, base) =>
    UpdateDockerHubCredential.make({
      payload: {
        revision: base.revision,
        username: username.trim(),
        ...(Str.isEmpty(token) ? {} : { credential: token }),
      },
    }),
  done: () => "Docker Hub account saved",
  body: (h, { subject, draft, saving, dialog, patch }) => {
    const { username, token } = draft;
    const stored = subject.hasCredential;
    return [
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
        onUpdate: (value) => patch({ username: value }),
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
        onEmit: { Updated: ({ value }) => patch({ token: value }) },
      }),
    ];
  },
});
