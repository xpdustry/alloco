import { useQuery } from "@tanstack/react-query";

import { rolesQuery } from "../api/auth.ts";
import { useCapabilities, useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { Field, Select } from "../ui/Field.tsx";
import type { Options } from "../ui/options.ts";
import { roleIcon } from "./RoleAccess.tsx";
import { BUILT_IN_ROLES, type RoleHome, roleGroupsOf, roleSummaryOf } from "./roles.ts";
import { useScopeOptions } from "./ScopeName.tsx";

type Role = Schemas["Role"];

type Named = Pick<Role, "id" | "name">;

/** A role that may be given, with what it gives. */
type Assignable = Named & { readonly permissions: ReadonlyArray<Schemas["Permission"]> };

/**
 * The roles access in `org` may be given as: the organisation's, or where the reader may not list
 * them, its built-in ones and those the list of members `named`, once read. `undefined` until it
 * is known which.
 */
export const useAssignable = (
  org: string,
  named: ReadonlyArray<Assignable> | undefined,
): ReadonlyArray<Assignable> | undefined => {
  const gate = useCapability(org === "" ? null : { action: "role.list", targets: { org } });
  const listed = useQuery({ ...rolesQuery(org), enabled: org !== "" && gate.allowed }).data?.roles;
  if (gate.allowed) return listed;
  if (gate.state === "checking") return undefined;
  const isBuiltIn = (role: Named) => BUILT_IN_ROLES.some((each) => each.id === role.id);
  return [...BUILT_IN_ROLES, ...(named?.filter((role) => !isBuiltIn(role)) ?? [])];
};

/**
 * Of `roles`, those the node lets the reader give everywhere `checksOf` asks: nobody hands out more
 * than they hold, so a role above theirs is not offered. All of them until the node answers, so the
 * field never empties while it does; `picked` stays, so the field still names what is chosen.
 */
export const useGrantable = <R extends Named>(
  roles: ReadonlyArray<R> | undefined,
  checksOf: (role: string) => ReadonlyArray<Schemas["Check"]>,
  picked: string,
): ReadonlyArray<R> | undefined => {
  const asked = (roles ?? []).flatMap((role) =>
    checksOf(role.id).map((check) => ({ role: role.id, check })),
  );
  const gates = useCapabilities(asked.map(({ check }) => check));
  const refused = new Set(
    asked.flatMap(({ role }, index) => (gates[index]?.state === "denied" ? [role] : [])),
  );
  return roles?.filter((role) => role.id === picked || !refused.has(role.id));
};

export const roleOptions = (roles: ReadonlyArray<Named>, home: RoleHome = "org"): Options =>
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
  readonly roles: ReadonlyArray<Named>;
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
