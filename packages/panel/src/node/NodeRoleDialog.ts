import { Access, Ids, System } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import {
  GrantMembership,
  RemoveMembership,
  UpdateMembership,
} from "../account/shared/accessCommands.ts";
import {
  NODE_BUILT_IN_ROLES,
  NODE_HOME,
  type NamedRole,
  roleOptions,
  roleSummaryOf,
} from "../account/shared/accessRoles.ts";
import { ListRoles } from "../account/shared/accountOrgNodeApi.ts";
import { FormDialog } from "../account/shared/FormDialog.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { CheckAccess } from "../api/sharedQueries.ts";
import { givableRoles } from "../org/assignableRoles.ts";
import { notice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { SelectField } from "../ui/SelectField.ts";

const NO_ROLE = "none";

const NodeRoleMessage = UiSchema.TaggedEnum({
  Opened: { person: System.Person },
  PickedRole: { value: Schema.String },
  Submitted: {},
  Succeeded: {},
  Failed: { problem: Problem },
  ClickedClose: {},
});
const Message = NodeRoleMessage;

const Closed = UiSchema.TaggedEnum({ Closed: {} });

const isRoleId = Schema.is(Ids.RoleId);

const roleCheck =
  (person: System.Person) =>
  ({ id }: NamedRole): Access.Check =>
    person.nodeMembership === null
      ? { action: "member.grant", targets: { scope: NODE_HOME, role: id } }
      : {
          action: "member.update",
          targets: { resource: person.nodeMembership.id, scope: NODE_HOME, role: id },
        };

const withoutRole = (losesPage: boolean) =>
  losesPage
    ? "Without a node role you lose access to this page."
    : "Only what their organisations give them.";

export const NodeRoleDialog = Html.component({
  name: "NodeRoleDialog",
  props: Schema.Struct({ person: Schema.NullOr(System.Person), meId: Ids.PersonId }),
  model: Schema.Struct({
    person: Schema.NullOr(System.Person),
    roleId: Schema.NullOr(Ids.RoleId),
    saving: Schema.Boolean,
    problem: Schema.NullOr(Problem),
  }),
  message: Message,
  events: Closed,
  queries: {
    roles: {
      query: ListRoles,
      args: ({ model }) => (model.person === null ? undefined : { home: NODE_HOME }),
    },
    offers: {
      query: CheckAccess,
      args: ({ model, queries }) =>
        model.person === null
          ? undefined
          : {
              checks: (retainedQueryValue(queries.roles)?.roles ?? NODE_BUILT_IN_ROLES).map(
                roleCheck(model.person),
              ),
            },
    },
  },
}).make({
  init: () => ({ person: null, roleId: null, saving: false, problem: null }),
  onPropsChange: ({ person }, previous) =>
    person !== null && previous.person === null ? Message.Opened({ person }) : undefined,
  update: {
    Opened: ($, { person }) =>
      $.set({
        person,
        roleId: person.nodeMembership?.roleId ?? null,
        saving: false,
        problem: null,
      }),
    PickedRole: ($, { value }) =>
      $.evolve({ roleId: isRoleId(value) ? value : null, problem: null }),
    Submitted: ($) => {
      const { person, roleId, saving } = $.model;
      if (person === null || saving || roleId === (person.nodeMembership?.roleId ?? null))
        return $.model;
      const { nodeMembership } = person;
      const settled = {
        onSuccess: () => Message.Succeeded(),
        onFailure: (error: unknown) => Message.Failed({ problem: problemOf(error) }),
      };
      const sending = $.evolve({ saving: true, problem: null });
      if (nodeMembership === null)
        return roleId === null
          ? $.model
          : sending.run(
              GrantMembership.make({
                payload: { personId: person.id, scope: NODE_HOME, roleId },
              }).pipe(Command.match(settled)),
            );
      const params = { membershipId: nodeMembership.id };
      return roleId === null
        ? sending.run(RemoveMembership.make({ params }).pipe(Command.match(settled)))
        : sending.run(
            UpdateMembership.make({ params, payload: { roleId } }).pipe(Command.match(settled)),
          );
    },
    Succeeded: ($) =>
      $.evolve({ saving: false })
        .send(
          ToastProvider,
          notice("success", `Node role saved for ${$.model.person?.username ?? "this person"}`),
        )
        .emit(Closed.Closed()),
    Failed: ($, { problem }) => $.evolve({ saving: false, problem }),
    ClickedClose: ($) => $.evolve({ problem: null }).emit(Closed.Closed()),
  },
  view: (h, { person, roleId, saving, problem }) => {
    const current = person?.nodeMembership?.roleId ?? null;
    const listed = retainedQueryValue(h.queries.roles)?.roles ?? NODE_BUILT_IN_ROLES;
    const roles =
      person === null
        ? []
        : givableRoles(
            listed,
            roleId ?? NO_ROLE,
            (role) => [roleCheck(person)(role)],
            h.queries.offers,
          );
    const changed = roleId !== current;
    return FormDialog(h, {
      key: "role",
      open: h.props.person !== null,
      title: `${person?.username ?? "This person"}'s node role`,
      description:
        "A node role applies to the whole node: every organisation, and the node itself.",
      submitLabel: "Save",
      saving,
      ready: changed,
      problem,
      on: {
        submit: Message.Submitted(),
        close: Message.ClickedClose(),
      },
      body: () => [
        h.div.class("flex min-w-0 flex-col gap-2").children(
          SelectField(h, {
            key: "role",
            props: {
              label: "Node role",
              labelLook: "quiet",
              value: roleId ?? NO_ROLE,
              options: [{ value: NO_ROLE, label: "No node role" }, ...roleOptions(roles, "node")],
              disabled: saving,
            },
            onEmit: { Picked: ({ value }) => Message.PickedRole({ value }) },
          }),
          h.p
            .class("text-xs text-pretty text-muted-foreground empty:hidden")
            .children(
              roleId === null
                ? withoutRole(person?.id === h.props.meId && current !== null)
                : roleSummaryOf(roleId),
            ),
        ),
      ],
    });
  },
});
