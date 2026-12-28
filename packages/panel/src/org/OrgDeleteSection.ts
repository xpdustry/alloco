import { Access } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { gateOf } from "../api/accessGates.ts";
import { CheckAccess } from "../api/sharedQueries.ts";
import { OpenPath } from "../navigation/Navigation.ts";
import { ValueRow } from "../ui/FormRows.ts";
import { GatedButton } from "../ui/GatedButton.ts";
import { Group } from "../ui/Group.ts";
import { makeConfirmAction } from "../ui/makeConfirmAction.ts";
import { Awaited } from "../ui/Together.ts";
import { DeleteOrganisation } from "./orgCommands.ts";

const { definition: DeleteOrganisationDialog } = makeConfirmAction({
  name: "DeleteOrganisationDialog",
  target: Access.Organisation,
  describe: ({ name }) => ({
    title: `Delete ${name}?`,
    description: "Every member loses access, and its settings are deleted. This cannot be undone.",
    confirmLabel: `Delete ${name}`,
    typeToConfirm: name,
  }),
  run: ({ id }) => DeleteOrganisation.make({ params: { orgId: id } }),
  done: ({ name }) => `${name} deleted`,
});

const OrgDeleteMessage = UiSchema.TaggedEnum({
  ClickedDelete: {},
  ClosedDelete: { confirmed: Schema.Boolean },
});
const Message = OrgDeleteMessage;

const removeCheck = (orgId: Access.Organisation["id"]): Access.Check => ({
  action: "org.delete",
  targets: { org: orgId },
});

export const OrgDeleteSection = Html.component({
  name: "OrgDeleteSection",
  props: Schema.Struct({ organisation: Access.Organisation }),
  model: Schema.Struct({ asking: Schema.Boolean }),
  message: Message,
  queries: {
    gates: {
      query: CheckAccess,
      args: ({ props }) => ({ checks: [removeCheck(props.organisation.id)] }),
    },
  },
}).make({
  init: () => ({ asking: false }),
  update: {
    ClickedDelete: ($) => $.evolve({ asking: true }),
    ClosedDelete: ($, { confirmed }) =>
      confirmed
        ? $.evolve({ asking: false }).run(
            OpenPath.make({ to: "/", replace: true }).pipe(Command.asNoop),
          )
        : $.evolve({ asking: false }),
  },
  view: (h, { asking }) => {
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
      DeleteOrganisationDialog(h, {
        key: "confirm-delete",
        props: { target: asking ? h.props.organisation : null },
        onEmit: { Closed: ({ confirmed }) => Message.ClosedDelete({ confirmed }) },
      }),
    );
  },
});
