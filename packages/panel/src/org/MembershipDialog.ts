import { Access, Ids } from "@alloco/contract";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import { Command, Component, type Query, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { GrantMembership, UpdateMembership } from "../account/shared/accessCommands.ts";
import { type AccessAnswers, gateOf } from "../account/shared/accessGates.ts";
import { type NamedRole, roleOptions, roleSummaryOf } from "../account/shared/accessRoles.ts";
import {
  AccountOrgNodeClient,
  ListPeople,
  ListRoles,
} from "../account/shared/accountOrgNodeApi.ts";
import { RolePreview } from "../account/shared/RolePreview.ts";
import { ListProjects, ListUnits } from "../api/queries.ts";
import { RetryReads } from "../api/refetch.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { CheckAccess, ListMemberships } from "../api/sharedQueries.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { Dialog, DialogCancel } from "../ui/Dialog.ts";
import { GatedButton } from "../ui/GatedButton.ts";
import { notice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { SelectField } from "../ui/SelectField.ts";
import { placeNamesOf } from "./accessByPlace.ts";
import { assignableRoles, givableRoles, roleListCheck } from "./assignableRoles.ts";
import { scopeChoicesOf, scopeSelectOptions, unitArgsIn } from "./scopeChoices.ts";

export const MembershipRequest = UiSchema.TaggedEnum({
  Add: { scope: Access.Scope },
  Edit: { membership: Access.Membership },
});
type MembershipRequest = typeof MembershipRequest.Type;

const Props = Schema.Struct({
  request: Schema.NullOr(MembershipRequest),
  orgId: Ids.OrgId,
  named: Schema.Array(Access.MembershipRole),
});

const Model = Schema.Struct({
  request: Schema.NullOr(MembershipRequest),
  personId: Schema.NullOr(Ids.PersonId),
  scope: Schema.NullOr(Access.Scope),
  roleId: Ids.RoleId,
  saving: Schema.Boolean,
  problem: Schema.NullOr(Problem),
});
type Model = typeof Model.Type;

const MembershipDialogMessage = UiSchema.TaggedEnum({
  Opened: { request: MembershipRequest },
  PickedPerson: { personId: Schema.String },
  PickedRole: { roleId: Schema.String },
  PickedScope: { scope: Schema.String },
  Submitted: {},
  SucceededSave: { title: Schema.String },
  FailedSave: { problem: Problem },
  ClickedClose: {},
  ClickedRetry: {},
});
const Message = MembershipDialogMessage;

const MembershipDialogEvents = UiSchema.TaggedEnum({ Closed: {} });

const EMPTY: Model = {
  request: null,
  personId: null,
  scope: null,
  roleId: Access.VIEWER_ROLE_ID,
  saving: false,
  problem: null,
};

const checkOf = (
  { request, personId, scope }: Model,
  roleId: Ids.RoleId,
  forPerson: boolean,
): Access.Check | null => {
  if (request === null || scope === null) return null;
  if (request._tag === "Edit")
    return {
      action: "member.update",
      targets: { resource: request.membership.id, role: roleId, scope },
    };
  return {
    action: "member.grant",
    targets: {
      scope,
      role: roleId,
      ...(forPerson && personId !== null ? { resource: personId } : {}),
    },
  };
};

const checksOf = (model: Model, roles: ReadonlyArray<NamedRole>) =>
  [...roles.map(({ id }) => checkOf(model, id, false)), checkOf(model, model.roleId, true)].filter(
    (check) => check !== null,
  );

const decodeRoleId = Schema.is(Ids.RoleId);

const heldOn = (
  list: Query.Result<typeof ListMemberships>,
  { personId, scope }: Model,
): { readonly role: string; readonly place: string } | null => {
  const members = retainedQueryValue(list);
  const found = members?.memberships.find(
    (each) => each.person.id === personId && each.scope === scope,
  );
  if (members === null || found === undefined) return null;
  return {
    role: members.roles.find(({ id }) => id === found.roleId)?.name ?? "Custom role",
    place: placeNamesOf(members)(found.scope),
  };
};

const statusOf = (
  model: Model,
  { named, orgId }: { readonly named: ReadonlyArray<NamedRole>; readonly orgId: Ids.OrgId },
  reads: {
    readonly roleGate: AccessAnswers;
    readonly roles: Query.Result<typeof ListRoles>;
    readonly offers: AccessAnswers;
    readonly members: Query.Result<typeof ListMemberships>;
  },
) => {
  const listed =
    assignableRoles({
      home: orgId,
      gates: reads.roleGate,
      roles: reads.roles,
      named,
    }) ?? [];
  const roles = givableRoles(
    listed,
    model.roleId,
    ({ id }) => {
      const check = checkOf(model, id, false);
      return check === null ? [] : [check];
    },
    reads.offers,
  );
  const picked = roles.find(({ id }) => id === model.roleId) ?? null;
  const check = checkOf(model, model.roleId, true);
  const gate = check === null ? null : gateOf(reads.offers, check);
  const already = model.request?._tag === "Add" ? heldOn(reads.members, model) : null;
  const changed =
    model.request?._tag === "Edit"
      ? model.scope !== model.request.membership.scope ||
        model.roleId !== model.request.membership.roleId
      : model.personId !== null && retainedQueryValue(reads.members) !== null;
  return { roles, picked, gate, already, ready: picked !== null && already === null && changed };
};

const MembershipDialogNoDeps = Html.component({
  name: "MembershipDialog",
  props: Props,
  model: Model,
  message: Message,
  events: MembershipDialogEvents,
  queries: {
    people: {
      query: ListPeople,
      args: ({ model }) => (model.request?._tag === "Add" ? {} : undefined),
    },
    projects: {
      query: ListProjects,
      args: ({ props, model }) =>
        model.request === null ? undefined : { params: { orgId: props.orgId } },
    },
    units: { queryMany: ListUnits, args: ({ queries }) => unitArgsIn(queries.projects) },
    roleGate: {
      query: CheckAccess,
      args: ({ props, model }) =>
        model.request === null ? undefined : { checks: [roleListCheck(props.orgId)] },
    },
    roles: {
      query: ListRoles,
      args: ({ props, model, queries }) =>
        model.request !== null && gateOf(queries.roleGate, roleListCheck(props.orgId)).allowed
          ? { home: props.orgId }
          : undefined,
    },
    members: {
      query: ListMemberships,
      args: ({ model }) =>
        model.request?._tag === "Add" && model.scope !== null
          ? { query: { scope: model.scope } }
          : undefined,
    },
    offers: {
      query: CheckAccess,
      args: ({ props, model, queries }) => {
        const roles = assignableRoles({
          home: props.orgId,
          gates: queries.roleGate,
          roles: queries.roles,
          named: props.named,
        });
        const checks = roles === null ? [] : checksOf(model, roles);
        return checks.length === 0 ? undefined : { checks };
      },
    },
  },
}).make({
  init: () => EMPTY,
  onPropsChange: ({ request }, previous) =>
    request !== null && !Equal.equals(request, previous.request)
      ? Message.Opened({ request })
      : undefined,
  update: {
    Opened: ($, { request }) =>
      $.set(
        request._tag === "Add"
          ? { ...EMPTY, request, scope: request.scope }
          : {
              ...EMPTY,
              request,
              scope: request.membership.scope,
              roleId: request.membership.roleId,
            },
      ),
    PickedPerson: ($, { personId }) => {
      const person = retainedQueryValue($.queries.people)?.people.find(({ id }) => id === personId);
      return person === undefined ? $.model : $.evolve({ personId: person.id, problem: null });
    },
    PickedRole: ($, { roleId }) =>
      decodeRoleId(roleId) ? $.evolve({ roleId, problem: null }) : $.model,
    PickedScope: ($, { scope }) => {
      const { choices } = scopeChoicesOf($.queries.projects, $.queries.units);
      const all = [Access.orgScope($.props.orgId), ...choices.map((each) => each.scope)];
      const picked = all.find((each) => each === scope);
      return picked === undefined ? $.model : $.evolve({ scope: picked, problem: null });
    },
    Submitted: ($) => {
      const { request, personId, scope, roleId, saving } = $.model;
      const status = statusOf($.model, $.props, $.queries);
      if (saving || request === null || scope === null) return $.model;
      if (!status.ready || status.gate?.allowed !== true) return $.model;
      const settled = (title: string) => ({
        onSuccess: () => Message.SucceededSave({ title }),
        onFailure: (error: unknown) => Message.FailedSave({ problem: problemOf(error) }),
      });
      const sending = $.evolve({ saving: true, problem: null });
      if (request._tag === "Edit")
        return sending.run(
          UpdateMembership.make({
            params: { membershipId: request.membership.id },
            payload: { scope, roleId },
          }).pipe(
            Command.match(settled(`Access updated for ${request.membership.person.username}`)),
          ),
        );
      return personId === null
        ? $.model
        : sending.run(
            GrantMembership.make({ payload: { personId, scope, roleId } }).pipe(
              Command.match(settled("Member added")),
            ),
          );
    },
    SucceededSave: ($, { title }) =>
      $.evolve({ saving: false })
        .send(ToastProvider, notice("success", title))
        .emit(MembershipDialogEvents.Closed()),
    FailedSave: ($, { problem }) => $.evolve({ saving: false, problem }),
    ClickedClose: ($) => $.emit(MembershipDialogEvents.Closed()),
    ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)),
  },
  view: (h, model) => {
    const { request, personId, scope, roleId, saving, problem } = model;
    const { queries } = h;
    const { roles, picked, gate, already, ready } = statusOf(model, h.props, queries);
    const choices = scopeChoicesOf(queries.projects, queries.units);
    const accounts = (retainedQueryValue(queries.people)?.people ?? []).filter(
      ({ disabled }) => !disabled,
    );
    const adding = request?._tag !== "Edit";
    const submit = adding ? "Add member" : "Save access";
    return Dialog(h, {
      key: "membership",
      open: h.props.request !== null,
      title:
        request?._tag === "Edit"
          ? `Edit access for ${request.membership.person.username}`
          : "Add member",
      description: adding
        ? "Assign a role to an existing account. Roles they have on other scopes stay in place."
        : "Changing the scope moves this role. Other roles stay in place.",
      dismissible: !saving,
      closeLabel: "Cancel",
      onClose: Message.ClickedClose(),
      body: () => [
        h.div.class("flex flex-col gap-4").children(
          !adding
            ? null
            : queries.people._tag === "Failure" && retainedQueryValue(queries.people) === null
              ? ProblemBanner(h, {
                  title: "Could not load the people on this node",
                  error: queries.people.cause,
                  retry: { onPress: Message.ClickedRetry(), pending: queries.people.waiting },
                })
              : SelectField(h, {
                  key: "person",
                  props: {
                    label: "Person",
                    labelLook: "quiet",
                    placeholder: "Choose an account",
                    value: personId,
                    options: accounts.map(({ id, username }) => ({ value: id, label: username })),
                    disabled: saving,
                  },
                  onEmit: { Picked: ({ value }) => Message.PickedPerson({ personId: value }) },
                }),
          h.div.class("grid gap-4 sm:grid-cols-2").children(
            h.div.class("flex min-w-0 flex-col gap-2").children(
              SelectField(h, {
                key: "role",
                props: {
                  label: "Role",
                  labelLook: "quiet",
                  value: roleId,
                  options: roleOptions(roles),
                  disabled: saving,
                },
                onEmit: { Picked: ({ value }) => Message.PickedRole({ roleId: value }) },
              }),
              h.p
                .class("text-xs text-pretty text-muted-foreground empty:hidden")
                .children(roleSummaryOf(roleId, scope ?? undefined)),
            ),
            h.div.class("flex min-w-0 flex-col gap-2").children(
              SelectField(h, {
                key: "scope",
                props: {
                  label: "Scope",
                  labelLook: "quiet",
                  value: scope,
                  options: scopeSelectOptions(h.props.orgId, choices),
                  disabled: saving,
                },
                onEmit: { Picked: ({ value }) => Message.PickedScope({ scope: value }) },
              }),
              scope === null || scope.startsWith("org:")
                ? null
                : h.p
                    .class("text-xs text-pretty text-muted-foreground")
                    .children("Servers in a project share its variables and private network."),
            ),
          ),
          picked === null || scope === null
            ? null
            : RolePreview(h, {
                key: "preview",
                props: { role: Struct.pick(picked, ["id", "permissions"]), scope },
              }),
          already === null
            ? null
            : h.p
                .class("text-sm text-pretty wrap-anywhere text-warning-foreground")
                .attr("role", "status")
                .children(
                  `${accounts.find(({ id }) => id === personId)?.username ?? "This person"} is already ${already.role} on ${already.place}. Change it from their row in the list of who has access there.`,
                ),
          problem === null ? null : ProblemBanner(h, { error: problem }),
        ),
      ],
      footer: (dialog) => [
        DialogCancel(h, dialog, { disabled: saving }),
        GatedButton(h, {
          key: "submit",
          props: {
            label: submit,
            variant: "default",
            gate: gate ?? { state: "checking", allowed: false, reason: null, missing: [] },
            loading: saving,
            disabled: !ready,
          },
          onEmit: { Pressed: () => Message.Submitted() },
        }),
      ],
    });
  },
});

export const MembershipDialog = MembershipDialogNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      ListPeople.layerLive,
      ListRoles.layerLive,
      ListMemberships.layerLive,
      CheckAccess.layerLive,
      GrantMembership.layerLasting,
      UpdateMembership.layerLasting,
    ).pipe(Layer.provide(AccountOrgNodeClient.layer)),
  ),
);
