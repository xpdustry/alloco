import { Access, Ids } from "@alloco/contract";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import { Command, Component, type Query, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { CreateInvite, WithdrawInvite } from "../account/shared/accessCommands.ts";
import {
  type AccessAnswers,
  CHECKING,
  deniedBecause,
  gateOf,
} from "../account/shared/accessGates.ts";
import {
  builtInRolesOf,
  catalogOfHome,
  homeScope,
  homeTargets,
  NODE_HOME,
  roleNameOf,
  roleOptions,
  roleSummaryOf,
  viewerRoleOf,
} from "../account/shared/accessRoles.ts";
import {
  AccessHome,
  AccountOrgNodeClient,
  ListRoles,
} from "../account/shared/accountOrgNodeApi.ts";
import { CopyFrame } from "../account/shared/CopyFrame.ts";
import { inviteLinkOf, invitePayloadOf, inviteScopesOf } from "../account/shared/inviteDetails.ts";
import { panelOrigin } from "../account/shared/panelOrigin.ts";
import { RolePreview } from "../account/shared/RolePreview.ts";
import { ListProjects, ListUnits } from "../api/queries.ts";
import { RetryReads } from "../api/refetch.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { CheckAccess } from "../api/sharedQueries.ts";
import { Button } from "../ui/Button.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { Dialog, DialogCancel } from "../ui/Dialog.ts";
import { GatedButton } from "../ui/GatedButton.ts";
import { Icon } from "../ui/Icons.ts";
import { notice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { SelectField } from "../ui/SelectField.ts";
import { givableRoles, roleListCheck } from "./assignableRoles.ts";
import { InviteScopePicker } from "./InviteScopePicker.ts";
import { InviteHeadline, InviteScopeList, scopeIcon } from "./InviteScopes.ts";
import { scopeChoicesOf, scopePhrase, unitArgsIn } from "./scopeChoices.ts";

const Props = Schema.Struct({
  open: Schema.Boolean,
  home: AccessHome,
  fixedScope: Schema.NullOr(Access.Scope),
});
type Props = typeof Props.Type;

const Model = Schema.Struct({
  opened: Schema.Boolean,
  scopes: Schema.NullOr(Schema.Array(Access.Scope)),
  roleId: Ids.RoleId,
  pending: Schema.Boolean,
  problem: Schema.NullOr(Problem),
  created: Schema.NullOr(Access.InviteCreated),
});
type Model = typeof Model.Type;

const InviteDialogMessage = UiSchema.TaggedEnum({
  Opened: {},
  PickedRole: { roleId: Schema.String },
  ChangedScopes: { scopes: Schema.NullOr(Schema.Array(Access.Scope)) },
  Submitted: {},
  SucceededCreate: { created: Schema.NullOr(Access.InviteCreated) },
  FailedAction: { problem: Problem },
  ClickedWithdraw: {},
  SucceededWithdraw: {},
  ClickedClose: {},
  ClickedRetry: {},
});
const Message = InviteDialogMessage;

const InviteDialogEvents = UiSchema.TaggedEnum({ Closed: {} });

const emptyFor = (home: AccessHome): Model => ({
  opened: false,
  scopes: null,
  roleId: viewerRoleOf(home),
  pending: false,
  problem: null,
  created: null,
});

const fixedOf = ({ home, fixedScope }: Props) => (home === NODE_HOME ? NODE_HOME : fixedScope);

const createCheck = (scope: Access.Scope, role?: Ids.RoleId): Access.Check => ({
  action: "invite.create",
  targets: { scope, ...(role === undefined ? {} : { role }) },
});

const withdrawCheck = ({ invite }: Access.InviteCreated): Access.Check => ({
  action: "invite.withdraw",
  targets: { resource: invite.id },
});

const listCheck = (home: AccessHome): Access.Check => ({
  action: "invite.list",
  targets: homeTargets(home),
});

const pickedScopesOf = (props: Props, model: Model, base: AccessAnswers) => {
  if (fixedOf(props) !== null || model.scopes !== null) return model.scopes;
  return gateOf(base, createCheck(homeScope(props.home))).state === "denied" ? [] : null;
};

const landingOf = (props: Props, scopes: ReadonlyArray<Access.Scope> | null) => {
  const fixed = fixedOf(props);
  return fixed === null ? (scopes ?? [homeScope(props.home)]) : [fixed];
};

const statusOf = (
  props: Props,
  model: Model,
  reads: {
    readonly base: AccessAnswers;
    readonly roles: Query.Result<typeof ListRoles>;
    readonly offers: AccessAnswers;
  },
) => {
  const scopes = pickedScopesOf(props, model, reads.base);
  const landing = landingOf(props, scopes);
  const asked = landing.length === 0 ? [homeScope(props.home)] : landing;
  const roles = givableRoles(
    retainedQueryValue(reads.roles)?.roles ??
      builtInRolesOf(props.home === NODE_HOME ? "node" : "org"),
    model.roleId,
    ({ id }) => asked.map((scope) => createCheck(scope, id)),
    reads.offers,
  );
  const gates = landing.map((scope) => ({
    scope,
    gate: gateOf(reads.offers, createCheck(scope, model.roleId)),
  }));
  return {
    scopes,
    roles,
    picked: roles.find(({ id }) => id === model.roleId) ?? null,
    payload: invitePayloadOf(landing, model.roleId),
    denied: gates.flatMap(({ scope, gate }) => (gate.state === "denied" ? [scope] : [])),
    gate: gates.find(({ gate }) => !gate.allowed)?.gate ?? gates[0]?.gate ?? null,
    previewScope: landing[0] ?? homeScope(props.home),
  };
};

const isRoleId = Schema.is(Ids.RoleId);

const InviteDialogNoDeps = Html.component({
  name: "InviteDialog",
  props: Props,
  model: Model,
  message: Message,
  events: InviteDialogEvents,
  queries: {
    projects: {
      query: ListProjects,
      args: ({ props: { home }, model }) =>
        model.opened && home !== NODE_HOME ? { params: { orgId: home } } : undefined,
    },
    units: { queryMany: ListUnits, args: ({ queries }) => unitArgsIn(queries.projects) },
    base: {
      query: CheckAccess,
      args: ({ props: { home }, model }) =>
        model.opened
          ? { checks: [roleListCheck(home), listCheck(home), createCheck(homeScope(home))] }
          : undefined,
    },
    roles: {
      query: ListRoles,
      args: ({ props: { home }, queries }) =>
        gateOf(queries.base, roleListCheck(home)).allowed ? { home } : undefined,
    },
    offers: {
      query: CheckAccess,
      args: ({ props, model, queries }) => {
        if (!model.opened) return undefined;
        if (model.created !== null) return { checks: [withdrawCheck(model.created)] };
        const landing = landingOf(props, pickedScopesOf(props, model, queries.base));
        const asked = landing.length === 0 ? [homeScope(props.home)] : landing;
        const roles =
          retainedQueryValue(queries.roles)?.roles ??
          builtInRolesOf(props.home === NODE_HOME ? "node" : "org");
        return {
          checks: asked.flatMap((scope) => roles.map(({ id }) => createCheck(scope, id))),
        };
      },
    },
  },
}).make({
  init: ($) => emptyFor($.props.home),
  onPropsChange: ({ open }, previous) => (open && !previous.open ? Message.Opened() : undefined),
  update: {
    Opened: ($) => $.set({ ...emptyFor($.props.home), opened: true }),
    PickedRole: ($, { roleId }) =>
      isRoleId(roleId) ? $.evolve({ roleId, problem: null }) : $.model,
    ChangedScopes: ($, { scopes }) => $.evolve({ scopes, problem: null }),
    Submitted: ($) => {
      const { payload, picked, gate } = statusOf($.props, $.model, $.queries);
      if ($.model.pending || payload === null || picked === null || gate?.allowed !== true)
        return $.model;
      return $.evolve({ pending: true, problem: null }).run(
        CreateInvite.make({ payload }).pipe(
          Command.match({
            onSuccess: (created) => Message.SucceededCreate({ created }),
            onFailure: (error) => Message.FailedAction({ problem: problemOf(error) }),
          }),
        ),
      );
    },
    SucceededCreate: ($, { created }) => $.evolve({ pending: false, created }),
    FailedAction: ($, { problem }) => $.evolve({ pending: false, problem }),
    ClickedWithdraw: ($) => {
      const { created, pending } = $.model;
      return created === null || pending
        ? $.model
        : $.evolve({ pending: true, problem: null }).run(
            WithdrawInvite.make({ params: { inviteId: created.invite.id } }).pipe(
              Command.match({
                onSuccess: () => Message.SucceededWithdraw(),
                onFailure: (error) => Message.FailedAction({ problem: problemOf(error) }),
              }),
            ),
          );
    },
    SucceededWithdraw: ($) =>
      $.set(emptyFor($.props.home))
        .send(ToastProvider, notice("success", "Invite withdrawn"))
        .emit(InviteDialogEvents.Closed()),
    ClickedClose: ($) => $.set(emptyFor($.props.home)).emit(InviteDialogEvents.Closed()),
    ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)),
  },
  view: (h, model) => {
    const { props, queries } = h;
    const { roleId, pending, problem, created } = model;
    const { home } = props;
    const status = statusOf(props, model, queries);
    const { scopes, roles, picked, payload, denied, gate, previewScope } = status;
    const choices = scopeChoicesOf(queries.projects, queries.units);
    const fixed = fixedOf(props);
    const listing = gateOf(queries.base, listCheck(home));
    const failed = problem === null ? null : ProblemBanner(h, { error: problem });
    const made = created === null ? null : inviteScopesOf(created.invite);
    const form = () => [
      h.div.class("flex flex-col gap-4").children(
        fixed === null
          ? null
          : h.p
              .class("flex min-w-0 items-center gap-2 text-sm font-medium")
              .children(
                Icon(h, scopeIcon(fixed), "text-muted-foreground"),
                h.span
                  .class("min-w-0 wrap-anywhere")
                  .children(
                    fixed === NODE_HOME ? "Node (all organisations)" : scopePhrase(fixed, choices),
                  ),
              ),
        h.div.class("flex min-w-0 flex-col gap-2").children(
          SelectField(h, {
            key: "role",
            props: {
              label: "Role",
              labelLook: "quiet",
              value: roleId,
              options: roleOptions(roles, catalogOfHome(home)),
              disabled: pending,
            },
            onEmit: { Picked: ({ value }) => Message.PickedRole({ roleId: value }) },
          }),
          h.p
            .class("text-xs text-pretty text-muted-foreground empty:hidden")
            .children(roleSummaryOf(roleId, previewScope)),
        ),
        fixed === null
          ? InviteScopePicker(h, {
              key: "scopes",
              props: {
                scopes,
                choices: choices.choices,
                denied,
                entireDenied: gateOf(queries.base, createCheck(homeScope(home))).state === "denied",
                loading: choices.loading,
                problem: choices.problem,
                disabled: pending,
              },
              onEmit: {
                Changed: ({ scopes: next }) => Message.ChangedScopes({ scopes: next }),
                Retried: () => Message.ClickedRetry(),
              },
            })
          : null,
        picked === null
          ? h.p
              .class("text-sm text-destructive")
              .attr("role", "alert")
              .children("This role is unavailable. Choose another role.")
          : RolePreview(h, {
              key: "preview",
              props: { role: Struct.pick(picked, ["id", "permissions"]), scope: previewScope },
            }),
        gate?.state === "denied"
          ? h.p.class("text-sm text-destructive").attr("role", "alert").children(gate.reason)
          : null,
        failed,
      ),
    ];
    const link = (invite: Access.InviteCreated) => [
      h.div.class("flex flex-col gap-3").children(
        h.div.class("rounded-lg border border-border/70 bg-muted/25 px-3 py-2.5").children(
          InviteHeadline(h, {
            roleId: invite.invite.roleId,
            roleName: roleNameOf(
              retainedQueryValue(queries.roles)?.roles ?? [],
              invite.invite.roleId,
            ),
            scopes: made ?? [],
            choices,
          }),
          made !== null && made.length > 1
            ? InviteScopeList(h, made, choices, "mt-2 max-h-36 overflow-y-auto")
            : null,
        ),
        CopyFrame(h, {
          key: "link",
          text: inviteLinkOf(panelOrigin(), invite.code),
          what: "Invite link",
        }),
        listing.state === "denied"
          ? h.p
              .class("text-xs text-muted-foreground")
              .children(
                "You cannot view this list of invites. After closing, ask an owner to withdraw this link.",
              )
          : null,
        failed,
      ),
    ];
    return Dialog(h, {
      key: "invite",
      open: props.open,
      title:
        created !== null
          ? "Invite link created"
          : home === NODE_HOME
            ? "Invite to this node"
            : "Create invite link",
      description:
        created === null
          ? "One use within 7 days. Replaces existing roles on the selected scopes."
          : "Copy this link before closing. You won’t see it again.",
      dismissible: !pending,
      closeLabel: "Cancel",
      onClose: Message.ClickedClose(),
      body: () => (created === null ? form() : link(created)),
      footer: (dialog) =>
        created === null
          ? [
              DialogCancel(h, dialog, { disabled: pending }),
              GatedButton(h, {
                key: "submit",
                props: {
                  label: "Create invite link",
                  variant: "default",
                  gate:
                    scopes?.length === 0
                      ? deniedBecause("Select at least one project or server.")
                      : (gate ?? CHECKING),
                  loading: pending,
                  disabled: payload === null || picked === null,
                },
                onEmit: { Pressed: () => Message.Submitted() },
              }),
            ]
          : [
              listing.state === "denied"
                ? GatedButton(h, {
                    key: "withdraw",
                    props: {
                      label: "Withdraw",
                      icon: "trash",
                      variant: "ghost",
                      gate: gateOf(queries.offers, withdrawCheck(created)),
                      loading: pending,
                    },
                    onEmit: { Pressed: () => Message.ClickedWithdraw() },
                  })
                : null,
              Button(h, {
                variant: "default",
                disabled: pending,
                onPress: Message.ClickedClose(),
                children: ["Done"],
              }),
            ],
    });
  },
});

export const InviteDialog = InviteDialogNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      ListRoles.layerLive,
      CheckAccess.layerLive,
      CreateInvite.layerLasting,
      WithdrawInvite.layerLasting,
    ).pipe(Layer.provide(AccountOrgNodeClient.layer)),
  ),
);
