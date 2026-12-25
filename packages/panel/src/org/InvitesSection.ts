import { Access, PermissionScopes } from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { WithdrawInvite } from "../account/shared/accessCommands.ts";
import { type Gate, gateOf } from "../account/shared/accessGates.ts";
import { homeScope, homeTargets, NODE_HOME, roleNameOf } from "../account/shared/accessRoles.ts";
import {
  AccessHome,
  AccountOrgNodeClient,
  ListInvites,
  ListPeople,
  ListRoles,
} from "../account/shared/accountOrgNodeApi.ts";
import { inviteScopesOf } from "../account/shared/inviteDetails.ts";
import { ReadState } from "../account/shared/ReadState.ts";
import { TitledGroup } from "../account/shared/TitledGroup.ts";
import { ListProjects, ListUnits } from "../api/queries.ts";
import { RetryReads } from "../api/refetch.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { GetMe } from "../api/session.ts";
import { CheckAccess, ListMemberships } from "../api/sharedQueries.ts";
import { Badge } from "../ui/Badge.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.ts";
import { CopyValue } from "../ui/CopyValue.ts";
import { notice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { isPast, nowStream, RelativeTime } from "../ui/RelativeTime.ts";
import { RemoveButton } from "../ui/RemoveButton.ts";
import { roleListCheck } from "./assignableRoles.ts";
import { InviteHeadline, InviteScopeList } from "./InviteScopes.ts";
import { type ScopeChoices, scopeChoicesOf, scopePhrase, unitArgsIn } from "./scopeChoices.ts";

const InvitesMessage = UiSchema.TaggedEnum({
  Ticked: { now: Schema.DateTimeUtc },
  ClickedWithdraw: { invite: Access.Invite },
  ConfirmedWithdraw: {},
  SucceededWithdraw: {},
  FailedWithdraw: { problem: Problem },
  ClosedDialog: {},
  ClickedRetry: {},
});
const Message = InvitesMessage;
type Message = typeof Message.Type;

const STATES = {
  pending: { label: "Pending", variant: "info" },
  used: { label: "Used", variant: "success" },
  withdrawn: { label: "Withdrawn", variant: "secondary" },
  expired: { label: "Expired", variant: "outline" },
} as const;

const visibleInvites = (
  invites: ReadonlyArray<Access.Invite>,
  scope: Access.Scope | null,
  now: DateTime.Utc | null,
): ReadonlyArray<Access.Invite> =>
  invites
    .map((invite) =>
      invite.state === "pending" && isPast(invite.expiresAt, now)
        ? { ...invite, state: "expired" as const }
        : invite,
    )
    .filter(
      (invite) =>
        scope === null || (invite.state === "pending" && inviteScopesOf(invite).includes(scope)),
    )
    .toSorted(
      (a, b) =>
        Number(a.state !== "pending") - Number(b.state !== "pending") ||
        DateTime.toEpochMillis(b.createdAt) - DateTime.toEpochMillis(a.createdAt),
    );

const listCheck = (home: AccessHome): Access.Check => ({
  action: "invite.list",
  targets: homeTargets(home),
});

const withdrawCheck = ({ id }: Access.Invite): Access.Check => ({
  action: "invite.withdraw",
  targets: { resource: id },
});

const InviteRow = (
  h: Html.H<Message>,
  options: {
    readonly invite: Access.Invite;
    readonly roleName: string;
    readonly author: string | null;
    readonly choices: ScopeChoices;
    readonly gate: Gate;
  },
) => {
  const { invite, roleName, author, choices, gate } = options;
  const scopes = inviteScopesOf(invite);
  const pending = invite.state === "pending";
  const { label, variant } = STATES[invite.state];
  return h.li
    .key(invite.id)
    .class("grid grid-cols-label-value items-center gap-x-3 gap-y-1 px-4 py-2.5 @md:flex")
    .children(
      h.div.class("min-w-0 flex-1").children(
        InviteHeadline(h, { roleId: invite.roleId, roleName, scopes, choices }),
        scopes.length > 1 ? InviteScopeList(h, scopes, choices, "mt-1.5") : null,
        h.div
          .class("mt-1 flex flex-wrap items-center gap-x-1 text-xs text-muted-foreground")
          .children(
            "Created by ",
            author === null
              ? CopyValue(h, {
                  key: `author:${invite.id}`,
                  props: { text: invite.createdBy, what: "Creator ID" },
                })
              : h.span.class("max-w-full truncate").children(author),
            h.span
              .class("ml-1")
              .children(
                RelativeTime(h, { key: `created:${invite.id}`, props: { at: invite.createdAt } }),
              ),
          ),
      ),
      pending
        ? h.span
            .key("expires")
            .class(
              "col-start-1 inline-flex shrink-0 gap-1 text-xs whitespace-nowrap text-muted-foreground",
            )
            .children(
              "Expires ",
              RelativeTime(h, { key: `expires:${invite.id}`, props: { at: invite.expiresAt } }),
            )
        : null,
      pending
        ? h.div
            .key("withdraw")
            .class("col-start-2 row-start-1 row-end-3 ml-auto")
            .children(
              RemoveButton(h, {
                key: `withdraw:${invite.id}`,
                label: `Withdraw the ${roleName} invite`,
                gate,
                onPress: Message.ClickedWithdraw({ invite }),
              }),
            )
        : Badge(h, { variant }).children(label),
    );
};

const InvitesSectionNoDeps = Html.component({
  name: "InvitesSection",
  props: Schema.Struct({ home: AccessHome, scope: Schema.NullOr(Access.Scope) }),
  model: Schema.Struct({
    now: Schema.NullOr(Schema.DateTimeUtc),
    withdrawing: Schema.NullOr(Access.Invite),
    pending: Schema.Boolean,
    problem: Schema.NullOr(Problem),
  }),
  message: Message,
  queries: {
    me: { query: GetMe, args: () => ({}) },
    gates: {
      query: CheckAccess,
      args: ({ props: { home } }) => ({ checks: [listCheck(home), roleListCheck(home)] }),
    },
    invites: {
      query: ListInvites,
      args: ({ props: { home }, queries }) =>
        gateOf(queries.gates, listCheck(home)).allowed ? { home } : undefined,
    },
    roles: {
      query: ListRoles,
      args: ({ props: { home }, queries }) =>
        gateOf(queries.gates, roleListCheck(home)).allowed ? { home } : undefined,
    },
    withdrawals: {
      query: CheckAccess,
      args: ({ queries }) => {
        const checks = (retainedQueryValue(queries.invites)?.invites ?? [])
          .filter(({ state }) => state === "pending")
          .map(withdrawCheck);
        return checks.length === 0 ? undefined : { checks };
      },
    },
    members: {
      query: ListMemberships,
      args: ({ props: { home, scope }, queries }) =>
        home === NODE_HOME || (retainedQueryValue(queries.invites)?.invites.length ?? 0) === 0
          ? undefined
          : { query: { scope: scope ?? homeScope(home) } },
    },
    people: {
      query: ListPeople,
      args: ({ queries }) =>
        retainedQueryValue(queries.me)?.node.includes("members.read") === true &&
        (retainedQueryValue(queries.invites)?.invites.length ?? 0) > 0
          ? {}
          : undefined,
    },
    projects: {
      query: ListProjects,
      args: ({ props: { home }, queries }) =>
        home === NODE_HOME || (retainedQueryValue(queries.invites)?.invites.length ?? 0) === 0
          ? undefined
          : { params: { orgId: home } },
    },
    units: { queryMany: ListUnits, args: ({ queries }) => unitArgsIn(queries.projects) },
  },
}).make({
  init: () => ({ now: null, withdrawing: null, pending: false, problem: null }),
  update: {
    Ticked: ($, { now }) => $.evolve({ now }),
    ClickedWithdraw: ($, { invite }) => $.evolve({ withdrawing: invite, problem: null }),
    ConfirmedWithdraw: ($) => {
      const { withdrawing, pending } = $.model;
      return withdrawing === null || pending
        ? $.model
        : $.evolve({ pending: true, problem: null }).run(
            WithdrawInvite.make({ params: { inviteId: withdrawing.id } }).pipe(
              Command.match({
                onSuccess: () => Message.SucceededWithdraw(),
                onFailure: (error) => Message.FailedWithdraw({ problem: problemOf(error) }),
              }),
            ),
          );
    },
    SucceededWithdraw: ($) =>
      $.evolve({ pending: false, withdrawing: null }).send(
        ToastProvider,
        notice("success", "Invite withdrawn"),
      ),
    FailedWithdraw: ($, { problem }) => $.evolve({ pending: false, problem }),
    ClosedDialog: ($) => $.evolve({ withdrawing: null, problem: null }),
    ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)),
  },
  subscriptions: () => [nowStream((now) => Message.Ticked({ now }))],
  view: (h, { now, withdrawing, pending, problem }) => {
    const { queries, props } = h;
    const { scope } = props;
    const listed = retainedQueryValue(queries.invites);
    const links = visibleInvites(listed?.invites ?? [], scope, now);
    const failed = queries.invites._tag === "Failure";
    const roles = retainedQueryValue(queries.roles)?.roles ?? [];
    const choices = scopeChoicesOf(queries.projects, queries.units);
    const authors = new Map([
      ...(retainedQueryValue(queries.people)?.people ?? []).map(
        ({ id, username }) => [id, username] as const,
      ),
      ...(retainedQueryValue(queries.members)?.memberships ?? []).map(
        ({ person }) => [person.id, person.username] as const,
      ),
    ]);
    const mine = retainedQueryValue(queries.me)?.person.id;
    const kind = scope === null ? null : PermissionScopes.kindOfScope(scope);
    const title =
      kind === "unit"
        ? "Pending server invites"
        : kind === "project"
          ? "Pending project invites"
          : "Invite links";
    return h.div.class("contents").children(
      links.length === 0 && !failed
        ? null
        : TitledGroup(h, {
            id: h.id("invites"),
            icon: "link",
            title,
            count: listed === null ? undefined : `${links.length}`,
            children: ReadState(h, {
              result: queries.invites,
              what: "invite links",
              className: "p-4",
              onRetry: Message.ClickedRetry(),
              children: () => [
                h.ul
                  .class("divide-y divide-border/60")
                  .attr("aria-labelledby", h.id("invites"))
                  .children(
                    links.map((invite) =>
                      InviteRow(h, {
                        invite,
                        roleName: roleNameOf(roles, invite.roleId),
                        author:
                          invite.createdBy === mine
                            ? "you"
                            : (authors.get(invite.createdBy) ?? null),
                        choices,
                        gate: gateOf(queries.withdrawals, withdrawCheck(invite)),
                      }),
                    ),
                  ),
              ],
            }),
          }),
      ConfirmDialog(h, {
        key: "withdraw",
        props: {
          open: withdrawing !== null,
          title: "Withdraw invite?",
          description:
            withdrawing === null
              ? ""
              : `Its link gives ${roleNameOf(roles, withdrawing.roleId)} access to ${inviteScopesOf(
                  withdrawing,
                )
                  .map((each) => scopePhrase(each, choices))
                  .join(", ")}. It will stop working immediately.`,
          confirmLabel: "Withdraw",
          pending,
          problem,
        },
        onEmit: {
          Confirmed: () => Message.ConfirmedWithdraw(),
          Closed: () => Message.ClosedDialog(),
        },
      }),
    );
  },
});

export const InvitesSection = InvitesSectionNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      ListInvites.layerLive,
      ListRoles.layerLive,
      ListMemberships.layerLive,
      ListPeople.layerLive,
      CheckAccess.layerLive,
      WithdrawInvite.layerLasting,
    ).pipe(Layer.provide(AccountOrgNodeClient.layer)),
  ),
);
