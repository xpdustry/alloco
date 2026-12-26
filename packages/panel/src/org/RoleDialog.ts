import { Access, Ids, Permissions } from "@alloco/contract";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { UpdateRole } from "../account/shared/accessCommands.ts";
import {
  type AccessAnswers,
  deniedBecause,
  type Gate,
  gateOf,
} from "../account/shared/accessGates.ts";
import {
  catalogOf,
  catalogOfHome,
  homeScope,
  homeTargets,
  listedIn,
  NODE_HOME,
  rebased,
  roleSummaryOf,
} from "../account/shared/accessRoles.ts";
import { AccessHome, AccountOrgNodeClient } from "../account/shared/accountOrgNodeApi.ts";
import { LockedBecause, rowReason } from "../account/shared/LockedBecause.ts";
import { quoted } from "../account/shared/permissionCatalogTree.ts";
import { PermissionOutline } from "../account/shared/PermissionOutline.ts";
import { roleOutlineProps } from "../account/shared/RolePreview.ts";
import { ListProjects, ListUnits } from "../api/queries.ts";
import { expecting, withReceipts } from "../api/Receipts.ts";
import { RetryReads } from "../api/refetch.ts";
import { CheckAccess } from "../api/sharedQueries.ts";
import { paths } from "../navigation/routes.ts";
import { Button } from "../ui/Button.ts";
import { Callout, ProblemBanner } from "../ui/Callout.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.ts";
import { Dialog } from "../ui/Dialog.ts";
import { GatedButton } from "../ui/GatedButton.ts";
import { Icon } from "../ui/Icons.ts";
import { Link } from "../ui/Link.ts";
import { Menu } from "../ui/Menu.ts";
import { notice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { UnsavedGuard } from "../ui/UnsavedGuard.ts";
import { changeText, RoleEdit, roleEditOf } from "./roleDraft.ts";
import { scopeChoicesOf, unitArgsIn } from "./scopeChoices.ts";

type Permission = Permissions.PermissionId;

const RoleAction = Schema.Literals(["duplicate", "rename", "delete"]);
type RoleAction = typeof RoleAction.Type;

const Props = Schema.Struct({
  home: AccessHome,
  roleId: Schema.NullOr(Ids.RoleId),
  roles: Schema.NullOr(Schema.Array(Access.Role)),
  holding: Schema.NullOr(Schema.Struct({ people: Schema.Finite, memberships: Schema.Finite })),
});
type Props = typeof Props.Type;

const Model = Schema.Struct({
  seen: Schema.NullOr(Access.Role),
  edit: Schema.NullOr(RoleEdit),
  along: Schema.Array(Access.Permission),
  saving: Schema.Boolean,
  asking: Schema.Boolean,
  problem: Schema.NullOr(Problem),
});
type Model = typeof Model.Type;

const RoleDialogMessage = UiSchema.TaggedEnum({
  Opened: { role: Schema.NullOr(Access.Role) },
  SawRole: { role: Access.Role },
  ChangedPermissions: {
    held: Schema.Array(Access.Permission),
    along: Schema.Array(Access.Permission),
  },
  ClickedLoad: {},
  ClickedDiscard: {},
  ClickedSave: {},
  SucceededSave: {},
  FailedSave: { problem: Problem },
  PickedAction: { action: RoleAction },
  ClickedClose: {},
  ConfirmedDiscard: {},
  ClickedKeep: {},
  ClickedRetry: {},
});
const Message = RoleDialogMessage;
type Message = typeof Message.Type;

const RoleDialogEvents = UiSchema.TaggedEnum({
  Closed: {},
  AskedFor: { role: Access.Role, action: RoleAction },
});

const liveIn = ({ roleId, roles }: Props) => roles?.find(({ id }) => id === roleId) ?? null;

const openedWith = (seen: Access.Role | null): Model => ({
  seen,
  edit: null,
  along: [],
  saving: false,
  asking: false,
  problem: null,
});

const roleCheck = (
  action: Access.Check["action"],
  home: AccessHome,
  roleId: Ids.RoleId,
): Access.Check => ({
  action,
  targets: { ...homeTargets(home), role: roleId },
});

export const createRoleCheck = (home: AccessHome): Access.Check => ({
  action: "role.create",
  targets: homeTargets(home),
});

export const updateRoleCheck = (home: AccessHome, roleId: Ids.RoleId) =>
  roleCheck("role.update", home, roleId);

const addCheck = (home: AccessHome, roleId: Ids.RoleId, id: Permission): Access.Check => ({
  action: "role.update",
  targets: {
    ...homeTargets(home),
    role: roleId,
    permissions: Permissions.sorted(Permissions.closed([id])),
  },
});

const givableIn = (home: AccessHome) =>
  Permissions.PERMISSIONS.filter(
    ({ id, floor }) => !floor && listedIn(catalogOfHome(home))(id),
  ).map(({ id }) => id);

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

const statusOf = (
  props: Props,
  { seen, edit }: Model,
  gates: AccessAnswers,
  offers: AccessAnswers,
) => {
  if (seen === null) return null;
  const { home } = props;
  const gone = props.roles !== null && liveIn(props) === null;
  const gate: Gate = gone
    ? deniedBecause("Someone else deleted this role. Nothing here can be saved.")
    : gateOf(gates, updateRoleCheck(home, seen.id));
  const editable = !seen.builtIn && gate.allowed;
  const lost = !seen.builtIn && gate.state === "denied";
  const current = roleEditOf(seen, lost ? null : edit);
  const judged = editable
    ? givableIn(home).map((id) => ({ id, gate: gateOf(offers, addCheck(home, seen.id, id)) }))
    : [];
  const ticked = judged.filter(({ id }) => current.permissions.includes(id));
  const stuck = ticked.filter(({ gate: each }) => each.state === "denied").map(({ id }) => id);
  const unsure = ticked.some(({ gate: each }) => !each.allowed && each.state !== "denied");
  const failed = ticked.some(({ gate: each }) => each.state === "failed");
  return {
    role: seen,
    gone,
    gate,
    editable,
    lost,
    ...current,
    judged,
    stuck,
    unsure,
    failed,
    ready: editable && current.dirty && !current.moved && stuck.length === 0 && !unsure,
  };
};

const HOLDERS = "flex items-center gap-1.5 text-muted-foreground";

const Holders = (h: Html.H<Message>, props: Props, role: Access.Role) => {
  const { home, holding } = props;
  if (role.holders === 0)
    return [h.span.class("text-muted-foreground").children("Not held by anyone")];
  if (holding === null) return [h.span.children(plural(role.holders, "holder"))];
  const others = Math.max(0, role.holders - holding.memberships);
  return [
    holding.people === 0
      ? null
      : Link(
          h,
          home === NODE_HOME ? paths.node("people") : paths.organisation(home, "members", role.id),
        )
          .class(HOLDERS, "touch-pad rounded-sm focus-ring hover:text-foreground hover:underline")
          .children(
            Icon(h, "users"),
            h.span.class("text-foreground tabular-nums").children(`${holding.people}`),
            holding.people === 1 ? "member" : "members",
          ),
    others === 0
      ? null
      : h.span
          .class(HOLDERS)
          .children(
            Icon(h, "key"),
            h.span.class("text-foreground tabular-nums").children(`${others}`),
            others === 1 ? "token or invite" : "tokens or invites",
          ),
  ];
};

const RoleDialogNoDeps = Html.component({
  name: "RoleDialog",
  props: Props,
  model: Model,
  message: Message,
  events: RoleDialogEvents,
  queries: {
    gates: {
      query: CheckAccess,
      args: ({ props, model: { seen } }) =>
        props.roleId === null || seen === null
          ? undefined
          : {
              checks: [
                createRoleCheck(props.home),
                updateRoleCheck(props.home, seen.id),
                roleCheck("role.delete", props.home, seen.id),
              ],
            },
    },
    offers: {
      query: CheckAccess,
      args: ({ props, model: { seen }, queries }) =>
        props.roleId === null ||
        seen === null ||
        seen.builtIn ||
        !gateOf(queries.gates, updateRoleCheck(props.home, seen.id)).allowed
          ? undefined
          : { checks: givableIn(props.home).map((id) => addCheck(props.home, seen.id, id)) },
    },
    projects: {
      query: ListProjects,
      args: ({ props: { home, roleId }, model: { seen } }) =>
        home === NODE_HOME || roleId === null || seen === null || seen.builtIn
          ? undefined
          : { params: { orgId: home } },
    },
    units: { queryMany: ListUnits, args: ({ queries }) => unitArgsIn(queries.projects) },
  },
}).make({
  init: ($) => openedWith(liveIn($.props)),
  onPropsChange: (props, previous) => {
    const live = liveIn(props);
    if (props.roleId !== null && props.roleId !== previous.roleId)
      return Message.Opened({ role: live });
    return live !== null && !Equal.equals(live, liveIn(previous))
      ? Message.SawRole({ role: live })
      : undefined;
  },
  update: {
    Opened: ($, { role }) => $.set(openedWith(role)),
    SawRole: ($, { role }) => $.evolve({ seen: role }),
    ChangedPermissions: ($, { held, along }) => {
      const { seen, edit, saving } = $.model;
      return seen === null || saving
        ? $.model
        : $.evolve({
            edit: { base: roleEditOf(seen, edit).base, permissions: held },
            along,
            problem: null,
          });
    },
    ClickedLoad: ($) => {
      const { seen, edit } = $.model;
      return seen === null || edit === null
        ? $.model
        : $.evolve({
            edit: {
              base: seen,
              permissions: rebased(edit.base.permissions, edit.permissions, seen.permissions),
            },
            along: [],
            problem: null,
          });
    },
    ClickedDiscard: ($) => $.evolve({ edit: null, along: [], problem: null }),
    ClickedSave: ($) => {
      const status = statusOf($.props, $.model, $.queries.gates, $.queries.offers);
      if ($.model.saving || status === null || !status.ready) return $.model;
      const { id, name, revision } = status.base;
      return $.evolve({ saving: true, problem: null }).run(
        UpdateRole.make({
          home: $.props.home,
          roleId: id,
          name,
          permissions: status.permissions,
          revision,
        }).pipe(
          Command.afterRefetch("5 seconds"),
          Command.match({
            onSuccess: () => Message.SucceededSave(),
            onFailure: (error) => Message.FailedSave({ problem: problemOf(error) }),
          }),
        ),
      );
    },
    SucceededSave: ($) =>
      $.evolve({ saving: false, edit: null, along: [] }).send(
        ToastProvider,
        notice("success", "Role saved"),
      ),
    FailedSave: ($, { problem }) => $.evolve({ saving: false, problem }),
    PickedAction: ($, { action }) =>
      $.model.seen === null
        ? $.model
        : $.emit(RoleDialogEvents.AskedFor({ role: $.model.seen, action })),
    ClickedClose: ($) => {
      const status = statusOf($.props, $.model, $.queries.gates, $.queries.offers);
      return status?.dirty === true
        ? $.evolve({ asking: true })
        : $.emit(RoleDialogEvents.Closed());
    },
    ConfirmedDiscard: ($) =>
      $.evolve({ asking: false, edit: null, along: [] }).emit(RoleDialogEvents.Closed()),
    ClickedKeep: ($) => $.evolve({ asking: false }),
    ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)),
  },
  subscriptions: ({ model }) => expecting([model.saving], () => model.saving),
  view: (h, model) => {
    const { props, queries } = h;
    const { home } = props;
    const { saving, asking, problem, along } = model;
    const status = statusOf(props, model, queries.gates, queries.offers);
    const open = props.roleId !== null && status?.role.id === props.roleId;
    const choices = scopeChoicesOf(queries.projects, queries.units);
    const placeName = (scope: string) => {
      if (scope === NODE_HOME) return "on the node";
      if (scope === homeScope(home)) return "in this organisation";
      const label = choices.choices.find((each) => each.scope === scope)?.label;
      return `on ${label ?? scope.slice(scope.indexOf(":") + 1)}`;
    };
    const actions = () => {
      if (status === null || status.gone) return null;
      const { role } = status;
      const create = gateOf(queries.gates, createRoleCheck(home));
      if (role.builtIn)
        return GatedButton(h, {
          key: "duplicate",
          props: { label: "Duplicate", icon: "copy", gate: create },
          onEmit: { Pressed: () => Message.PickedAction({ action: "duplicate" }) },
        });
      const remove = gateOf(queries.gates, roleCheck("role.delete", home, role.id));
      const entries = [
        { value: "duplicate", label: "Duplicate", icon: "copy", disabled: !create.allowed },
        { value: "rename", label: "Rename", icon: "edit", disabled: !status.gate.allowed },
        {
          value: "delete",
          label: "Delete",
          icon: "trash",
          disabled: !remove.allowed || role.holders > 0,
          danger: true,
        },
      ] as const;
      return entries.every(({ disabled }) => disabled)
        ? null
        : Menu(h, {
            key: "actions",
            props: { label: `Actions for ${role.name}`, entries },
            onEmit: {
              Picked: ({ value }) =>
                entries.flatMap((each) =>
                  each.value === value ? [Message.PickedAction({ action: each.value })] : [],
                )[0],
            },
          });
    };
    return h.div.class("contents").children(
      Dialog(h, {
        key: "role",
        open,
        side: "right",
        title: status?.role.name ?? "Role",
        description:
          status === null
            ? ""
            : status.role.builtIn
              ? (roleSummaryOf(status.role.id) ?? "Built-in role")
              : status.editable
                ? "Saved changes apply at once to everyone with this role."
                : "What this role gives everyone who holds it.",
        dismissible: !saving,
        onClose: Message.ClickedClose(),
        body: () => {
          if (status === null) return [];
          const { role, editable, lost, gone } = status;
          return [
            h.div.class("flex flex-col gap-3").children(
              h.div
                .class("flex flex-wrap items-center justify-between gap-x-4 gap-y-2")
                .children(
                  h.div
                    .class("flex flex-wrap items-center gap-3 text-xs")
                    .children(Holders(h, props, role)),
                  status.role.builtIn ? null : actions(),
                ),
              role.builtIn
                ? h.p
                    .class("text-xs text-muted-foreground")
                    .children(
                      "Built-in roles are fixed. Duplicate this one to change what it gives.",
                    )
                : null,
              !role.builtIn && role.holders > 0 && editable
                ? h.p
                    .class("text-xs text-muted-foreground")
                    .children(
                      `To delete this role, first reassign its ${plural(role.holders, "holder")} and revoke pending invites.`,
                    )
                : null,
              lost
                ? Callout(h, {
                    tone: gone ? "warning" : "note",
                    title: status.gate.reason ?? "You cannot change this role.",
                    children: model.edit === null ? [] : ["Your unsaved changes are not shown."],
                  })
                : null,
              status.failed
                ? ProblemBanner(h, {
                    title: "Could not check what you can add",
                    error: queries.offers._tag === "Failure" ? queries.offers.cause : null,
                    retry: { onPress: Message.ClickedRetry(), pending: queries.offers.waiting },
                  })
                : null,
              status.stuck.length === 0
                ? null
                : Callout(h, {
                    tone: "warning",
                    title: `Untick ${status.stuck.length === 1 ? "it" : "them"} to save`,
                    children: [
                      `You cannot add ${quoted(
                        status.stuck.map((id) => Permissions.labelOn(id, homeScope(home))),
                      )} where this role is held.`,
                    ],
                  }),
              editable
                ? LockedBecause(h, {
                    lead: "You can only add what you hold yourself where this role is held.",
                    gates: status.judged.map(({ gate }) => gate),
                    name: placeName,
                  })
                : null,
              PermissionOutline(h, {
                key: role.id,
                props: role.builtIn
                  ? {
                      ...roleOutlineProps(role, homeScope(home)),
                      listed: Permissions.PERMISSION_IDS.filter(listedIn(catalogOf(role.id, home))),
                      flush: false,
                    }
                  : {
                      label: `Permissions for ${role.name}`,
                      held: status.permissions,
                      along: along.filter((id) => status.permissions.includes(id)),
                      elsewhere: true,
                      floor: "noted",
                      listed: Permissions.PERMISSION_IDS.filter(listedIn(catalogOfHome(home))),
                      scope: homeScope(home),
                      blocked: status.judged.flatMap(({ id, gate }) => {
                        const reason =
                          status.permissions.includes(id) && gate.state !== "denied"
                            ? null
                            : rowReason(gate);
                        return reason === null ? [] : [{ id, reason }];
                      }),
                      editable,
                      disabled: saving,
                    },
                onEmit: { Changed: (next) => Message.ChangedPermissions(next) },
              }),
            ),
          ];
        },
        footer: () => {
          if (status === null) return [];
          if (status.role.builtIn) return [actions()];
          if (!status.editable)
            return [Button(h, { onPress: Message.ClickedClose(), children: ["Close"] })];
          return [
            h.div.class("basis-full empty:hidden").children(
              status.moved
                ? Callout(h, {
                    tone: "warning",
                    title: "Someone else changed this role",
                    children: [
                      "Load their change to keep your edits on top of it, or discard yours to start again from theirs.",
                    ],
                    actions: [
                      Button(h, {
                        size: "sm",
                        onPress: Message.ClickedLoad(),
                        children: ["Load their change"],
                      }),
                    ],
                  })
                : problem === null
                  ? null
                  : ProblemBanner(h, { error: problem }),
            ),
            h.span
              .class("mr-auto text-xs text-muted-foreground phone:basis-full")
              .attr("role", "status")
              .children(changeText(status.base.permissions, status.permissions)),
            Button(h, {
              variant: "ghost",
              disabled: model.edit === null || saving,
              onPress: Message.ClickedDiscard(),
              children: ["Discard"],
            }),
            GatedButton(h, {
              key: "save",
              props: {
                label: "Save changes",
                variant: "default",
                gate: status.gate,
                loading: saving,
                disabled: !status.ready,
              },
              onEmit: { Pressed: () => Message.ClickedSave() },
            }),
          ];
        },
      }),
      ConfirmDialog(h, {
        key: "discard",
        props: {
          open: open && asking,
          title: "Discard unsaved changes?",
          description: `Your changes to ${status?.role.name ?? "this role"} have not been saved.`,
          confirmLabel: "Discard changes",
          cancelLabel: "Keep editing",
          pending: false,
          problem: null,
        },
        onEmit: {
          Confirmed: () => Message.ConfirmedDiscard(),
          Closed: () => Message.ClickedKeep(),
        },
      }),
      UnsavedGuard(h, {
        key: "guard",
        props: {
          unsaved: open && (status.dirty || saving) ? status.role.name : null,
          saving,
        },
      }),
    );
  },
});

export const RoleDialog = RoleDialogNoDeps.pipe(
  withReceipts,
  Component.provide(
    Layer.mergeAll(CheckAccess.layerLive, UpdateRole.layerLasting).pipe(
      Layer.provide(AccountOrgNodeClient.layer),
    ),
  ),
);
