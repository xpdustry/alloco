import { useQuery } from "@tanstack/react-query";

import { rolesQuery } from "../api/auth.ts";
import type { Schemas } from "../api/client.ts";
import { Field, Select } from "../ui/Field.tsx";
import type { Options } from "../ui/options.ts";
import { roleIcon } from "./RoleAccess.tsx";
import { type RoleHome, roleGroupsOf, roleSummaryOf } from "./roles.ts";
import { useScopeOptions } from "./ScopeName.tsx";

type Role = Schemas["Role"];

export const useRoles = (org: string) => useQuery(rolesQuery(org)).data?.roles;

export const roleOptions = (
  roles: ReadonlyArray<Pick<Role, "id" | "name">>,
  home: RoleHome = "org",
): Options =>
  roleGroupsOf(roles, home).flatMap(({ group, roles: grouped }): Options => {
    const options = grouped.map((role) => ({
      value: role.id,
      label: role.name,
      icon: roleIcon(role.id),
    }));
    return group === null ? options : [{ group, options }];
  });

export function PlaceAndRole({
  org,
  roles,
  scope,
  roleId,
  onScope,
  onRole,
}: {
  readonly org: string;
  readonly roles: ReadonlyArray<Pick<Role, "id" | "name">>;
  readonly scope: string;
  readonly roleId: string;
  readonly onScope: (scope: string) => void;
  readonly onRole: (role: string) => void;
}) {
  const scopes = useScopeOptions(org);
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <Field label="Role" hint={roleSummaryOf(roleId, scope) ?? undefined}>
        {(id, hint) => (
          <Select
            id={id}
            aria-describedby={hint}
            value={roleId}
            options={roleOptions(roles)}
            onValueChange={onRole}
          />
        )}
      </Field>
      <Field
        label="Scope"
        hint={
          scope.startsWith("org:")
            ? undefined
            : "Servers in a project share its variables and private network."
        }
      >
        {(id, hint) => (
          <Select
            id={id}
            aria-describedby={hint}
            value={scope}
            options={scopes}
            onValueChange={onScope}
          />
        )}
      </Field>
    </div>
  );
}
