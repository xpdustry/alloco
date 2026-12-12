import { useQuery } from "@tanstack/react-query";

import { rolesQuery } from "../api/auth.ts";
import type { Schemas } from "../api/client.ts";
import { PROJECT_SHARING } from "../projects/ProjectDialogs.tsx";
import { Field, Select } from "../ui/Field.tsx";
import type { Options } from "../ui/options.ts";
import { type RoleHome, roleGroupsOf, roleSummaryOf } from "./grid.ts";
import { roleIcon } from "./RoleAccess.tsx";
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

const CEILING = "You can only grant permissions up to your own level.";

/** Says what the picked built-in role is for, then the grant ceiling. */
const roleHint = (roleId: string, scope: string) => {
  const summary = roleSummaryOf(roleId, scope);
  return summary === null ? CEILING : `${summary} ${CEILING}`;
};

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
      <Field label="Role" hint={roleHint(roleId, scope)}>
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
      <Field label="Scope" hint={PROJECT_SHARING}>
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
