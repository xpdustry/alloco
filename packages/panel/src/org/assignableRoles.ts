import type { Access } from "@alloco/contract";
import type { Query } from "effect/ui";

import { BUILT_IN_ROLES, homeTargets, type NamedRole } from "../access/accessRoles.ts";
import type { AccessHome, ListRoles } from "../access/accountOrgNodeApi.ts";
import { type AccessAnswers, gateOf } from "../api/accessGates.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";

export const roleListCheck = (home: AccessHome): Access.Check => ({
  action: "role.list",
  targets: homeTargets(home),
});

export const assignableRoles = (options: {
  readonly home: AccessHome;
  readonly gates: AccessAnswers;
  readonly roles: Query.Result<typeof ListRoles>;
  readonly named: ReadonlyArray<NamedRole>;
}): ReadonlyArray<NamedRole> | null => {
  const { home, gates, roles, named } = options;
  const gate = gateOf(gates, roleListCheck(home));
  if (gate.allowed) return retainedQueryValue(roles)?.roles ?? null;
  if (gate.state === "checking") return null;
  return [
    ...BUILT_IN_ROLES,
    ...named.filter(({ id }) => !BUILT_IN_ROLES.some((role) => role.id === id)),
  ];
};

export const givableRoles = (
  roles: ReadonlyArray<NamedRole>,
  picked: string,
  checksOf: (role: NamedRole) => ReadonlyArray<Access.Check>,
  offers: AccessAnswers,
) =>
  roles.filter(
    (role) =>
      role.id === picked ||
      checksOf(role).every((check) => gateOf(offers, check).state !== "denied"),
  );
