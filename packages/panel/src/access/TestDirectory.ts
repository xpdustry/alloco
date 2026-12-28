import { Access, BuiltInRoles, Ids } from "@alloco/contract";

import type { Giving } from "../account/agentTokenForm.ts";
import { type GrantDirectory, permissionsOfRoleIn } from "../account/grantDirectory.ts";
import { ALLOWED, deniedBecause, type Gate } from "../api/accessGates.ts";
import { placesOf } from "./grantScopes.ts";

const ACME = Ids.OrgId.make("org_01kbx6z1yq8wqz3y3m2v9n4t6a");
const BETA = Ids.OrgId.make("org_01kbx6z1yq8wqz3y3m2v9n4t6b");
const NIGHT = Ids.OrgId.make("org_01kbx6z1yq8wqz3y3m2v9n4t6c");
const CLOSED = Ids.OrgId.make("org_01kbx6z1yq8wqz3y3m2v9n4t6d");
const WEB = Ids.ProjectId.make("prj_01kbx6z1yq8wqz3y3m2v9n4t6e");
export const CREW = Ids.RoleId.make("rol_01kbx6z1yq8wqz3y3m2v9n4t6f");
export const UNREADABLE = Ids.RoleId.make("rol_01kbx6z1yq8wqz3y3m2v9n4t6g");

export const acme = Access.orgScope(ACME);
export const beta = Access.orgScope(BETA);
export const night = Access.orgScope(NIGHT);
export const closed = Access.orgScope(CLOSED);
export const web = Access.projectScope(WEB);

export const directory: GrantDirectory = {
  places: [
    ...placesOf(
      [
        { id: ACME, name: "acme" },
        { id: BETA, name: "beta" },
        { id: NIGHT, name: "night" },
        { id: CLOSED, name: "closed" },
      ],
      (org) => (org === BETA ? [{ id: WEB, name: "web" }] : []),
      () => [],
    ),
  ],
  roles: [{ home: ACME, roles: [{ id: CREW, name: "Crew", permissions: ["power.control"] }] }],
  rolesLoading: false,
  complete: true,
  problem: null,
};

export const permissionsOf = permissionsOfRoleIn(directory);
const { OWNER_ROLE_ID, VIEWER_ROLE_ID } = BuiltInRoles;

const HELD = new Map<string, string>([
  [acme, OWNER_ROLE_ID],
  [web, OWNER_ROLE_ID],
  [night, VIEWER_ROLE_ID],
]);

export const answered = ({ targets }: Access.Check): Gate => {
  const allowed = (targets.grants ?? []).every((grant) => {
    const held = permissionsOf(grant.scope, HELD.get(grant.scope) ?? "");
    const asked =
      "roleId" in grant ? permissionsOf(grant.scope, grant.roleId) : new Set([grant.permission]);
    return held !== undefined && asked !== undefined && [...asked].every((id) => held.has(id));
  });
  return allowed ? ALLOWED : deniedBecause("no");
};

export const giving: Giving = {
  state: "known",
  gives: (scope, role) =>
    answered({
      action: "token.mint",
      targets: { grants: [{ scope, roleId: Ids.RoleId.make(role) }] },
    }).allowed,
};
export const unanswered: Giving = { state: "checking", gives: () => false };
