import type { System } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { gateOf } from "../account/shared/accessGates.ts";
import { GetDockerHubCredential } from "../account/shared/accountOrgNodeApi.ts";
import { ReadState } from "../account/shared/ReadState.ts";
import { TitledGroup } from "../account/shared/TitledGroup.ts";
import { RetryReads } from "../api/refetch.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { CheckAccess } from "../api/sharedQueries.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.ts";
import { ValueRow } from "../ui/FormRows.ts";
import { GatedButton } from "../ui/GatedButton.ts";
import { Icon } from "../ui/Icons.ts";
import { notice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { Awaited } from "../ui/Together.ts";
import { DOCKER_HUB_CHECK, DockerHubDialog } from "./DockerHubDialog.ts";
import { UpdateDockerHubCredential } from "./nodeCommands.ts";

const DockerHubMessage = UiSchema.TaggedEnum({
  ClickedEdit: {},
  ClickedRemove: { revision: Schema.Int },
  ConfirmedRemove: {},
  SucceededRemove: {},
  FailedRemove: { problem: Problem },
  ClosedDialog: {},
  ClickedRetry: {},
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
    pending: Schema.Boolean,
    problem: Schema.NullOr(Problem),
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
  init: () => ({ editing: false, removing: null, pending: false, problem: null }),
  update: {
    ClickedEdit: ($) => $.evolve({ editing: true }),
    ClickedRemove: ($, { revision }) => $.evolve({ removing: revision, problem: null }),
    ConfirmedRemove: ($) => {
      const { removing, pending } = $.model;
      return removing === null || pending
        ? $.model
        : $.evolve({ pending: true, problem: null }).run(
            UpdateDockerHubCredential.make({
              payload: { revision: removing, username: null },
            }).pipe(
              Command.match({
                onSuccess: () => Message.SucceededRemove(),
                onFailure: (error) => Message.FailedRemove({ problem: problemOf(error) }),
              }),
            ),
          );
    },
    SucceededRemove: ($) =>
      $.evolve({ pending: false, removing: null }).send(
        ToastProvider,
        notice("success", "Docker Hub account removed"),
      ),
    FailedRemove: ($, { problem }) => $.evolve({ pending: false, problem }),
    ClosedDialog: ($) => $.evolve({ editing: false, removing: null, problem: null }),
    ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)),
  },
  view: (h, { editing, removing, pending, problem }) => {
    const { gates, credential } = h.queries;
    const gate = gateOf(gates, DOCKER_HUB_CHECK);
    const account = retainedQueryValue(credential);
    const set = account !== null && account.username !== null;
    if (!gate.allowed)
      return h.div.class("contents").children(gate.state === "checking" ? Awaited(h) : null);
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
          onRetry: Message.ClickedRetry(),
          children: (read) => Rows(h, read),
        }),
      }),
      account === null
        ? null
        : DockerHubDialog(h, {
            key: "edit-dialog",
            props: { open: editing, credential: account },
            onEmit: { Closed: () => Message.ClosedDialog() },
          }),
      ConfirmDialog(h, {
        key: "remove-dialog",
        props: {
          open: removing !== null,
          title: "Remove Docker Hub account?",
          description:
            "The stored token will be permanently deleted. Pulls from Docker Hub that no organisation's registry integration covers go back to anonymous pull limits.",
          confirmLabel: "Remove account",
          pending,
          problem,
        },
        onEmit: {
          Confirmed: () => Message.ConfirmedRemove(),
          Closed: () => Message.ClosedDialog(),
        },
      }),
    );
  },
});
