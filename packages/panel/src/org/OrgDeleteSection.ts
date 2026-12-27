import { Access } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { gateOf } from "../account/shared/accessGates.ts";
import { CheckAccess } from "../api/sharedQueries.ts";
import { OpenPath } from "../navigation/Navigation.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.ts";
import { ValueRow } from "../ui/FormRows.ts";
import { GatedButton } from "../ui/GatedButton.ts";
import { Group } from "../ui/Group.ts";
import { notice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { Awaited } from "../ui/Together.ts";
import { DeleteOrganisation } from "./orgCommands.ts";

const OrgDeleteMessage = UiSchema.TaggedEnum({
  ClickedDelete: {},
  ClosedDelete: {},
  ConfirmedDelete: {},
  SucceededDelete: { name: Schema.String },
  FailedDelete: { problem: Problem },
});
const Message = OrgDeleteMessage;

const removeCheck = (orgId: Access.Organisation["id"]): Access.Check => ({
  action: "org.delete",
  targets: { org: orgId },
});

export const OrgDeleteSection = Html.component({
  name: "OrgDeleteSection",
  props: Schema.Struct({ organisation: Access.Organisation }),
  model: Schema.Struct({
    asking: Schema.Boolean,
    deleting: Schema.Boolean,
    problem: Schema.NullOr(Problem),
  }),
  message: Message,
  queries: {
    gates: {
      query: CheckAccess,
      args: ({ props }) => ({ checks: [removeCheck(props.organisation.id)] }),
    },
  },
}).make({
  init: () => ({ asking: false, deleting: false, problem: null }),
  update: {
    ClickedDelete: ($) => $.evolve({ asking: true, problem: null }),
    ClosedDelete: ($) => $.evolve({ asking: false, problem: null }),
    ConfirmedDelete: ($) => {
      const { id, name } = $.props.organisation;
      return $.model.deleting
        ? $.model
        : $.evolve({ deleting: true, problem: null }).run(
            DeleteOrganisation.make({ params: { orgId: id } }).pipe(
              Command.match({
                onSuccess: () => Message.SucceededDelete({ name }),
                onFailure: (error) => Message.FailedDelete({ problem: problemOf(error) }),
              }),
            ),
          );
    },
    SucceededDelete: ($, { name }) =>
      $.evolve({ asking: false, deleting: false })
        .send(ToastProvider, notice("success", `${name} deleted`))
        .run(OpenPath.make({ to: "/", replace: true }).pipe(Command.asNoop)),
    FailedDelete: ($, { problem }) => $.evolve({ deleting: false, problem }),
  },
  view: (h, { asking, deleting, problem }) => {
    const { id, name } = h.props.organisation;
    const remove = gateOf(h.queries.gates, removeCheck(id));
    return h.div.class("contents").children(
      Awaited(h, remove.state === "checking"),
      remove.state === "denied" || remove.state === "checking"
        ? null
        : h.div
            .key("delete")
            .class("contents")
            .children(
              Group(h, {
                id: h.id("delete"),
                label: "Delete organisation",
                tone: "danger",
                children: [
                  ValueRow(h, {
                    key: "delete",
                    label: `Delete ${name}`,
                    description:
                      "Only available once all projects have been removed. Deletes all members, roles, invites, shares, and port ranges.",
                    children: [
                      GatedButton(h, {
                        key: "delete",
                        props: {
                          label: "Delete organisation",
                          icon: "trash",
                          variant: "destructive",
                          gate: remove,
                        },
                        onEmit: { Pressed: () => Message.ClickedDelete() },
                      }),
                    ],
                  }),
                ],
              }),
            ),
      ConfirmDialog(h, {
        key: "confirm-delete",
        props: {
          open: asking,
          title: `Delete ${name}?`,
          description:
            "Every member loses access, and its settings are deleted. This cannot be undone.",
          confirmLabel: `Delete ${name}`,
          typeToConfirm: name,
          pending: deleting,
          problem,
        },
        onEmit: {
          Confirmed: () => Message.ConfirmedDelete(),
          Closed: () => Message.ClosedDelete(),
        },
      }),
    );
  },
});
