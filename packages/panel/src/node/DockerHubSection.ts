import type { System } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { GetDockerHubCredential } from "../access/accountOrgNodeApi.ts";
import { gateOf } from "../api/accessGates.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { CheckAccess } from "../api/sharedQueries.ts";
import { ValueRow } from "../ui/FormRows.ts";
import { GatedButton } from "../ui/GatedButton.ts";
import { Icon } from "../ui/Icons.ts";
import { makeConfirmAction } from "../ui/makeConfirmAction.ts";
import { ReadState } from "../ui/ReadState.ts";
import { TitledGroup } from "../ui/TitledGroup.ts";
import { Awaited } from "../ui/Together.ts";
import { DOCKER_HUB_CHECK, DockerHubDialog } from "./DockerHubDialog.ts";
import { UpdateDockerHubCredential } from "./nodeCommands.ts";

const { definition: RemoveDockerHubDialog } = makeConfirmAction({
  name: "RemoveDockerHubDialog",
  target: Schema.Int,
  describe: () => ({
    title: "Remove Docker Hub account?",
    description:
      "The stored token will be permanently deleted. Pulls from Docker Hub that no organisation's registry integration covers go back to anonymous pull limits.",
    confirmLabel: "Remove account",
  }),
  run: (revision) => UpdateDockerHubCredential.make({ payload: { revision, username: null } }),
  done: "Docker Hub account removed",
});

const DockerHubMessage = UiSchema.TaggedEnum({
  ClickedEdit: {},
  ClickedRemove: { revision: Schema.Int },
  ClosedDialog: {},
});
const Message = DockerHubMessage;
type Message = typeof Message.Type;

const Rows = (h: Html.H<Message>, { username, hasCredential }: System.DockerHubCredential) => [
  ValueRow(h, {
    key: "username",
    label: "Username",
    children: [
      username === null
        ? h.span.class("text-sm text-muted-foreground").children("Anonymous pulls")
        : h.span.class("font-mono text-xs").children(username),
    ],
  }),
  username === null
    ? null
    : ValueRow(h, {
        key: "token",
        label: "Access token",
        children: [
          hasCredential
            ? h.span
                .class("inline-flex items-center gap-1 text-sm")
                .children(Icon(h, "lock", "size-3"), "Token stored")
            : h.span
                .class("flex items-start gap-1.5 text-sm")
                .children(
                  Icon(h, "alert", "mt-0.5 shrink-0 text-warning"),
                  "No token yet, so pulls are anonymous.",
                ),
        ],
      }),
];

export const DockerHubSection = Html.component({
  name: "DockerHubSection",
  model: Schema.Struct({
    editing: Schema.Boolean,
    removing: Schema.NullOr(Schema.Int),
  }),
  message: Message,
  queries: {
    gates: { query: CheckAccess, args: () => ({ checks: [DOCKER_HUB_CHECK] }) },
    credential: {
      query: GetDockerHubCredential,
      args: ({ queries }) => (gateOf(queries.gates, DOCKER_HUB_CHECK).allowed ? {} : undefined),
    },
  },
}).make({
  init: () => ({ editing: false, removing: null }),
  update: {
    ClickedEdit: ($) => $.evolve({ editing: true }),
    ClickedRemove: ($, { revision }) => $.evolve({ removing: revision }),
    ClosedDialog: ($) => $.evolve({ editing: false, removing: null }),
  },
  view: (h, { editing, removing }) => {
    const { gates, credential } = h.queries;
    const gate = gateOf(gates, DOCKER_HUB_CHECK);
    const account = retainedQueryValue(credential);
    const set = account !== null && account.username !== null;
    if (!gate.allowed)
      return h.div.class("contents").children(Awaited(h, gate.state === "checking"));
    return h.div.class("contents").children(
      TitledGroup(h, {
        id: h.id("docker-hub"),
        icon: "package",
        title: "Docker Hub",
        description: "Used for docker.io pulls when the organisation has no matching registry.",
        actions: [
          set
            ? GatedButton(h, {
                key: "remove",
                props: { label: "Remove", icon: "trash", variant: "ghost", gate },
                onEmit: {
                  Pressed: () => Message.ClickedRemove({ revision: account.revision }),
                },
              })
            : null,
          account === null
            ? null
            : GatedButton(h, {
                key: "edit",
                props: {
                  label: set ? "Edit" : "Add account",
                  icon: set ? "edit" : "plus",
                  gate,
                },
                onEmit: { Pressed: () => Message.ClickedEdit() },
              }),
        ],
        children: ReadState(h, {
          result: credential,
          what: "the Docker Hub account",
          className: "p-4",
          children: (read) => Rows(h, read),
        }),
      }),
      account === null
        ? null
        : DockerHubDialog(h, {
            key: "edit-dialog",
            props: { open: editing, subject: account, gate },
            onEmit: { Closed: () => Message.ClosedDialog() },
          }),
      RemoveDockerHubDialog(h, {
        key: "remove-dialog",
        props: { target: removing },
        onEmit: { Closed: () => Message.ClosedDialog() },
      }),
    );
  },
});
