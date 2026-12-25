import { Access, Ids, Permissions, PermissionScopes } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { Disclosure } from "../../ui/Disclosure.ts";
import { catalogOf, NODE_HOME } from "./accessRoles.ts";
import { PermissionOutline } from "./PermissionOutline.ts";

export const roleOutlineProps = (
  role: { readonly id: Ids.RoleId; readonly permissions: ReadonlyArray<Permissions.PermissionId> },
  scope: Access.Scope,
) => {
  const kind =
    scope === NODE_HOME && catalogOf(role.id, NODE_HOME) === "org"
      ? "org"
      : PermissionScopes.kindOfScope(scope);
  const works = (id: Permissions.PermissionId) => PermissionScopes.reaches(id, kind);
  return {
    label: "Permissions this role gives",
    held: role.permissions.filter(works),
    elsewhere: true,
    floor: "noted" as const,
    listed: Permissions.PERMISSION_IDS.filter(works),
    scope,
    editable: false,
    flush: true,
  };
};

const RolePreviewMessage = UiSchema.TaggedEnum({ Toggled: { open: Schema.Boolean } });

export const RolePreview = Html.component({
  name: "RolePreview",
  props: Schema.Struct({
    role: Schema.Struct({ id: Ids.RoleId, permissions: Schema.Array(Access.Permission) }),
    scope: Access.Scope,
  }),
  model: Schema.Struct({ open: Schema.Boolean }),
  message: RolePreviewMessage,
}).make({
  init: () => ({ open: false }),
  update: { Toggled: ($, { open }) => $.evolve({ open }) },
  view: (h, { open }) =>
    h.div.class("overflow-hidden rounded-lg border").children(
      Disclosure(h, {
        key: "permissions",
        open,
        onToggle: (next) => RolePreviewMessage.Toggled({ open: next }),
        summary: ["Permissions"],
        className: "border-t px-4 py-2",
        children: [
          PermissionOutline(h, {
            key: `${h.props.role.id}@${h.props.scope}`,
            props: roleOutlineProps(h.props.role, h.props.scope),
          }),
        ],
      }),
    ),
});
