import { Access, Permissions } from "@alloco/contract";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import { rebased } from "../account/shared/accessRoles.ts";

type Permission = Permissions.PermissionId;

export const MAX_ROLE_NAME = 64;

export const RoleSeed = Schema.Struct({
  name: Schema.String,
  permissions: Schema.Array(Access.Permission),
  from: Schema.NullOr(Schema.String),
});
export type RoleSeed = typeof RoleSeed.Type;

export const BLANK_ROLE: RoleSeed = { name: "", permissions: [], from: null };

export const copyOfRole = ({ name, permissions }: Access.Role): RoleSeed => ({
  name: `${name} copy`.slice(0, MAX_ROLE_NAME),
  permissions,
  from: name,
});

const sameSet = (a: ReadonlyArray<Permission>, b: ReadonlyArray<Permission>) =>
  Equal.equals(Permissions.sorted(a), Permissions.sorted(b));

export const isSeedChanged = (
  seed: RoleSeed,
  name: string,
  permissions: ReadonlyArray<Permission>,
) => name.trim() !== seed.name || !sameSet(permissions, seed.permissions);

export const RoleEdit = Schema.Struct({
  base: Access.Role,
  permissions: Schema.Array(Access.Permission),
  /** Someone else changed the role below this edit. */
  merged: Schema.Boolean,
});
export type RoleEdit = typeof RoleEdit.Type;

/** Keeps what someone added and took away on top of the latest permissions of the role. */
export const roleEditOf = (live: Access.Role, edit: RoleEdit | null) => {
  if (edit === null)
    return {
      base: live,
      permissions: Permissions.sorted(live.permissions),
      dirty: false,
      merged: false,
    };
  const same = sameSet(live.permissions, edit.base.permissions);
  const permissions = same
    ? Permissions.sorted(edit.permissions)
    : rebased(edit.base.permissions, edit.permissions, live.permissions);
  const dirty = !sameSet(permissions, live.permissions);
  return { base: live, permissions, dirty, merged: dirty && (edit.merged || !same) };
};

export const changeText = (base: ReadonlyArray<Permission>, draft: ReadonlyArray<Permission>) => {
  const added = draft.filter((id) => !base.includes(id)).length;
  const removed = base.filter((id) => !draft.includes(id)).length;
  const text = [
    ...(added > 0 ? [`${added} to add`] : []),
    ...(removed > 0 ? [`${removed} to take away`] : []),
  ].join(", ");
  return Str.isEmpty(text) ? "No changes" : text;
};
