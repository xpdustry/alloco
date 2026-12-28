import { Access, Ids, type Permissions } from "@alloco/contract";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { DeleteRole, UpdateRole } from "../access/accessCommands.ts";
import {
  catalogOf,
  catalogOfHome,
  holdingsOf,
  homeScope,
  inRoleOrder,
  listedIn,
  ORG_ROLES,
  splitRoles,
} from "../access/accessRoles.ts";
import { AccessHome, ListRoles } from "../access/accountOrgNodeApi.ts";
import { GROUP_IDS, inView, isFloor, settled, tallyOf } from "../access/permissionCatalogTree.ts";
import { FLOOR_NOTE, PermissionOutline } from "../access/PermissionOutline.ts";
import { gateOf } from "../api/accessGates.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { CheckAccess, ListMemberships } from "../api/sharedQueries.ts";
import { Badge } from "../ui/Badge.ts";
import { Button, PlainButton } from "../ui/Button.ts";
import { FilterField } from "../ui/FilterField.ts";
import { FoldContent, Folding } from "../ui/Fold.ts";
import { SectionBand } from "../ui/FoldSection.ts";
import { GatedButton } from "../ui/GatedButton.ts";
import { Icon } from "../ui/Icons.ts";
import { ListGroup } from "../ui/ListGroup.ts";
import { makeConfirmAction } from "../ui/makeConfirmAction.ts";
import { makeFormDialog } from "../ui/makeFormDialog.ts";
import { NoMatch } from "../ui/NoMatch.ts";
import { ReadState } from "../ui/ReadState.ts";
import { RoleGlyph } from "../ui/RoleGlyph.ts";
import { TextField } from "../ui/TextField.ts";
import { NewRoleDialog } from "./NewRoleDialog.ts";
import { createRoleCheck, RoleDialog, updateRoleCheck } from "./RoleDialog.ts";
import { BLANK_ROLE, copyOfRole, RoleSeed } from "./roleDraft.ts";

type Permission = Permissions.PermissionId;

export const ROLES_NOTE = `${FLOOR_NOTE} Built-in roles are fixed. Duplicate one to customise it.`;

const ORG_ROLES_NOTE =
  "Given on the node, these apply in every organisation. They do not give control of the node itself.";

const Asking = Schema.Struct({ action: Schema.Literals(["rename", "delete"]), role: Access.Role });

const RenameRoleSubject = Schema.Struct({
  home: AccessHome,
  role: Access.Role,
});

const { definition: RenameRoleDialog } = makeFormDialog({
  name: "RenameRoleDialog",
  subject: RenameRoleSubject,
  draft: Schema.Struct({ name: Schema.String }),
  title: ({ role }) => `Rename ${role.name}`,
  submitLabel: "Rename",
  seed: ({ role }) => ({ name: role.name }),
  blockedBy: ({ name }, { role }) =>
    Str.isEmpty(name.trim()) || name.trim() === role.name ? "Enter a new name." : null,
  submit: ({ name }, { home, role }) =>
    UpdateRole.make({
      home,
      roleId: role.id,
      name: name.trim(),
      permissions: role.permissions,
      revision: role.revision,
    }),
  done: () => "Role renamed",
  body: (h, { draft, disabled, dialog, edit }) => [
    TextField(h, {
      key: "name",
      label: "Name",
      value: draft.name,
      disabled,
      onUpdate: (name) => edit({ name }),
      decorate: (input) => dialog.initialFocus(input),
    }),
  ],
});

const { definition: DeleteRoleDialog } = makeConfirmAction({
  name: "DeleteRoleDialog",
  target: Schema.Struct({ home: AccessHome, role: Access.Role }),
  describe: ({ role }) => ({
    title: `Delete ${role.name}?`,
    description: "No members, tokens, or invites use this role. This action cannot be undone.",
    confirmLabel: "Delete role",
  }),
  run: ({ home, role }) => DeleteRole.make({ home, roleId: role.id }),
  done: "Role deleted",
});

const RolesSectionMessage = UiSchema.TaggedEnum({
  UpdatedQuery: { query: Schema.String },
  ToggledRole: { roleId: Ids.RoleId, open: Schema.Boolean },
  ClickedOpen: { roleId: Ids.RoleId },
  ClosedRole: {},
  ClickedNew: {},
  AskedFor: { role: Access.Role, action: Schema.Literals(["duplicate", "rename", "delete"]) },
  ClosedNew: {},
  ClosedAsked: { deleted: Schema.Boolean },
});
const Message = RolesSectionMessage;
type Message = typeof Message.Type;

const RolesSectionEvents = UiSchema.TaggedEnum({ LeftRole: {} });

const countedIn = (role: Access.Role, home: AccessHome) => {
  const listed = listedIn(catalogOf(role.id, home));
  return (id: Permission) => !isFloor(id) && listed(id);
};

interface FoundRole {
  readonly role: Access.Role;
  readonly by: "name" | "permission";
}

const findRoles = (
  roles: ReadonlyArray<Access.Role>,
  home: AccessHome,
  query: string,
): ReadonlyArray<FoundRole> => {
  const wanted = query.trim().toLowerCase();
  return roles.flatMap((role): ReadonlyArray<FoundRole> => {
    if (role.name.toLowerCase().includes(wanted)) return [{ role, by: "name" }];
    const gives = settled(role.permissions, true);
    const counted = countedIn(role, home);
    const holds = (id: Permission) => counted(id) && gives.has(id);
    return GROUP_IDS.some((group) => inView(group, holds, wanted, homeScope(home)).length > 0)
      ? [{ role, by: "permission" }]
      : [];
  });
};

const membersText = (count: number) => {
  if (count === 0) return "No members";
  return `${count} ${count === 1 ? "member" : "members"}`;
};

const RoleRow = (
  h: Html.H<Message>,
  options: {
    readonly home: AccessHome;
    readonly role: Access.Role;
    readonly open: boolean;
    readonly find: string | null;
    readonly people: number | null;
    readonly editable: boolean;
  },
) => {
  const { home, role, open, find, people, editable } = options;
  const counted = countedIn(role, home);
  const tally = tallyOf(settled(role.permissions, true), counted, true);
  return h.li.key(role.id).children(
    Folding(h, {
      key: `role:${role.id}`,
      open,
      onToggle: (next) => Message.ToggledRole({ roleId: role.id, open: next }),
      view: (fold) =>
        fold.root(h.div).children(
          h.div
            .class(
              "relative flex items-center gap-2 px-4 py-2.5 transition-colors hover:bg-accent/40 @md/group:gap-3",
            )
            .children(
              fold
                .trigger(
                  PlainButton(h).class(
                    "group flex min-h-11 min-w-0 flex-1 items-center gap-2 text-left outline-none after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset @md/group:gap-3",
                  ),
                )
                .children(
                  h.span
                    .class(
                      "grid size-8 shrink-0 place-items-center rounded-lg bg-muted/50 @md/group:size-9",
                    )
                    .children(RoleGlyph(h, role.id, "size-4.5")),
                  h.span.class("min-w-0 flex-1").children(
                    h.span.class("flex items-center gap-2").children(
                      h.span.class("min-w-0 text-sm font-medium wrap-anywhere").children(role.name),
                      role.builtIn
                        ? Badge(h, {
                            variant: "outline",
                            className: "hidden @md/group:inline-flex",
                          }).children("Built-in")
                        : null,
                    ),
                    h.span
                      .class(
                        "mt-0.5 flex flex-wrap gap-x-2 text-xs text-muted-foreground tabular-nums @md/group:gap-x-2.5",
                      )
                      .children(
                        h.span.children(`${tally.held} of ${tally.total} permissions`),
                        people === null ? null : h.span.children(membersText(people)),
                      ),
                  ),
                  Icon(
                    h,
                    "chevronDown",
                    "text-muted-foreground duration-200 ease-panel group-data-[panel-open]:rotate-180 motion-safe:transition-transform",
                  ),
                ),
              Button(h, {
                size: "sm",
                className: "relative w-16",
                label: `${editable ? "Edit" : "Details of"} ${role.name}`,
                onPress: Message.ClickedOpen({ roleId: role.id }),
                children: [editable ? "Edit" : "Details"],
              }),
            ),
          FoldContent(
            h,
            fold,
            [
              PermissionOutline(h, {
                key: `gives:${role.id}`,
                props: {
                  label: `What ${role.name} gives`,
                  held: role.permissions,
                  elsewhere: true,
                  floor: "hidden",
                  listed: role.permissions.filter(counted),
                  scope: homeScope(home),
                  heldOnly: true,
                  ...(find === null ? {} : { find }),
                  editable: false,
                  flush: true,
                },
              }),
            ],
            "border-t border-border/60 bg-background/40 px-4 py-3 @xl/group:pl-16",
          ),
        ),
    }),
  );
};

export const RolesSection = Html.component({
  name: "RolesSection",
  props: Schema.Struct({
    home: AccessHome,
    roleId: Schema.NullOr(Ids.RoleId),
  }),
  model: Schema.Struct({
    query: Schema.String,
    unfolded: Schema.Array(Ids.RoleId),
    shut: Schema.Array(Ids.RoleId),
    opened: Schema.NullOr(Ids.RoleId),
    seed: Schema.NullOr(RoleSeed),
    asking: Schema.NullOr(Asking),
  }),
  message: Message,
  events: RolesSectionEvents,
  queries: {
    roles: { query: ListRoles, args: ({ props: { home } }) => ({ home }) },
    members: {
      query: ListMemberships,
      args: ({ props: { home } }) => ({ query: { scope: homeScope(home) } }),
    },
    gates: {
      query: CheckAccess,
      args: ({ props: { home }, queries }) => ({
        checks: [
          createRoleCheck(home),
          ...(retainedQueryValue(queries.roles)?.roles ?? [])
            .filter(({ builtIn }) => !builtIn)
            .map(({ id }) => updateRoleCheck(home, id)),
        ],
      }),
    },
  },
}).make({
  init: () => ({
    query: "",
    unfolded: [],
    shut: [],
    opened: null,
    seed: null,
    asking: null,
  }),
  update: {
    UpdatedQuery: ($, { query }) => $.evolve({ query, shut: [] }),
    ToggledRole: ($, { roleId, open }) => {
      const flipped = (ids: ReadonlyArray<Ids.RoleId>, on: boolean) => [
        ...ids.filter((id) => id !== roleId),
        ...(on ? [roleId] : []),
      ];
      const found = findRoles(
        retainedQueryValue($.queries.roles)?.roles ?? [],
        $.props.home,
        $.model.query,
      );
      return found.some(({ role, by }) => role.id === roleId && by === "permission")
        ? $.evolve({ shut: (ids) => flipped(ids, !open) })
        : $.evolve({ unfolded: (ids) => flipped(ids, open) });
    },
    ClickedOpen: ($, { roleId }) => $.evolve({ opened: roleId }),
    ClosedRole: ($) => {
      const next = $.evolve({ opened: null });
      return $.props.roleId === null ? next : next.emit(RolesSectionEvents.LeftRole());
    },
    ClickedNew: ($) => $.evolve({ seed: BLANK_ROLE }),
    AskedFor: ($, { role, action }) => {
      if (action !== "duplicate") return $.evolve({ asking: { action, role } });
      const next = $.evolve({ opened: null, seed: copyOfRole(role) });
      return $.props.roleId === null ? next : next.emit(RolesSectionEvents.LeftRole());
    },
    ClosedNew: ($) => $.evolve({ seed: null }),
    ClosedAsked: ($, { deleted }) => {
      const next = $.evolve({
        asking: null,
        opened: (opened) => (deleted ? null : opened),
      });
      return deleted && $.props.roleId !== null ? next.emit(RolesSectionEvents.LeftRole()) : next;
    },
  },
  view: (h, model) => {
    const { home, roleId } = h.props;
    const { roles, members, gates } = h.queries;
    const { query, asking } = model;
    const all = retainedQueryValue(roles)?.roles ?? null;
    const found = findRoles(inRoleOrder(all ?? [], catalogOfHome(home)), home, query);
    const memberships = retainedQueryValue(members)?.memberships ?? null;
    const holdings = memberships === null ? null : holdingsOf(memberships, home);
    const create = gateOf(gates, createRoleCheck(home));
    const shownId = model.opened ?? roleId;
    return h.div.class("contents").children(
      ListGroup(h, {
        label: "Roles",
        count:
          all === null
            ? null
            : { shown: found.length, total: all.length, one: "role", many: "roles" },
        toolbar: [
          FilterField(h, {
            label: "Find a role or permission",
            placeholder: "Role or permission",
            className: "min-w-32 flex-1",
            value: query,
            onUpdate: (next) => Message.UpdatedQuery({ query: next }),
          }),
        ],
        actions: [
          GatedButton(h, {
            key: "new",
            props: {
              label: "New",
              rest: "role",
              icon: "plus",
              variant: "default",
              gate: create,
            },
            onEmit: { Pressed: () => Message.ClickedNew() },
          }),
        ],
        children: ReadState(h, {
          result: roles,
          what: "the roles",
          className: "p-4",
          children: (listed) =>
            found.length === 0
              ? [
                  NoMatch(h, {
                    title: `No role or permission matches “${query.trim()}”`,
                    onClear: Message.UpdatedQuery({ query: "" }),
                  }),
                ]
              : splitRoles(found, ({ role }) => role.id, catalogOfHome(home)).map(
                  ({ group, roles: grouped }) =>
                    h.section
                      .key(group ?? "all")
                      .class("not-first:border-t")
                      .attr("aria-label", group ?? "Roles")
                      .children(
                        group === null
                          ? null
                          : SectionBand(h, {
                              label: group,
                              kept: grouped.length,
                              total:
                                splitRoles(listed.roles, ({ id }) => id, catalogOfHome(home)).find(
                                  (each) => each.group === group,
                                )?.roles.length ?? grouped.length,
                              text: group === ORG_ROLES ? ORG_ROLES_NOTE : null,
                            }),
                        h.ul
                          .class(
                            "divide-y divide-border/60",
                            group !== null && "border-t border-border/60",
                          )
                          .attr("aria-label", group ?? "Roles")
                          .children(
                            grouped.map(({ role, by }) =>
                              RoleRow(h, {
                                home,
                                role,
                                open:
                                  by === "permission"
                                    ? !model.shut.includes(role.id)
                                    : model.unfolded.includes(role.id),
                                find: by === "permission" ? query : null,
                                people:
                                  holdings === null ? null : (holdings.get(role.id)?.people ?? 0),
                                editable:
                                  !role.builtIn &&
                                  gateOf(gates, updateRoleCheck(home, role.id)).allowed,
                              }),
                            ),
                          ),
                      ),
                ),
        }),
      }),
      RoleDialog(h, {
        key: "role",
        props: {
          home,
          roleId: shownId,
          roles: all,
          holding:
            holdings === null || shownId === null
              ? null
              : (holdings.get(shownId) ?? { people: 0, memberships: 0 }),
        },
        onEmit: {
          Closed: () => Message.ClosedRole(),
          AskedFor: (asked) => Message.AskedFor(asked),
        },
      }),
      NewRoleDialog(h, {
        key: "new-role",
        props: { home, seed: model.seed, gate: create },
        onEmit: { Closed: () => Message.ClosedNew() },
      }),
      RenameRoleDialog(h, {
        key: "rename",
        props: {
          open: asking?.action === "rename",
          subject: asking?.action === "rename" ? { home, role: asking.role } : null,
        },
        onEmit: {
          Closed: () => Message.ClosedAsked({ deleted: false }),
        },
      }),
      DeleteRoleDialog(h, {
        key: "delete",
        props: { target: asking?.action === "delete" ? { home, role: asking.role } : null },
        onEmit: {
          Closed: ({ confirmed }) => Message.ClosedAsked({ deleted: confirmed }),
        },
      }),
    );
  },
});
