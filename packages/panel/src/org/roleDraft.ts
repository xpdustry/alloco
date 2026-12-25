import { Access, Permissions } from "@alloco/contract";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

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
});
export type RoleEdit = typeof RoleEdit.Type;

export const roleEditOf = (live: Access.Role, edit: RoleEdit | null) => {
  if (edit === null)
    return {
      base: live,
      permissions: Permissions.sorted(live.permissions),
      dirty: false,
      moved: false,
    };
  const base = sameSet(live.permissions, edit.base.permissions) ? live : edit.base;
  return {
    base,
    permissions: Permissions.sorted(edit.permissions),
    dirty: !sameSet(edit.permissions, base.permissions),
    moved: base.revision !== live.revision,
  };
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
