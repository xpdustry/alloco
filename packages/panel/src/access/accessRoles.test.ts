import { Access, Ids } from "@alloco/contract";
import { describe, expect, it } from "@effect/vitest";

import { holdingsOf, inRoleOrder, NODE_HOME, rebased, roleGroupsOf } from "./accessRoles.ts";

describe("roles", () => {
  it("list Owner, Host, Maintainer, Operator, Viewer, then custom roles by name", () => {
    const roles = [
      { id: "rol_custom_b", name: "Moderator" },
      { id: "rol_00000000000000000000000003", name: "Viewer" },
      { id: "rol_00000000000000000000000002", name: "Operator" },
      { id: "rol_custom_a", name: "Builder" },
      { id: "rol_00000000000000000000000008", name: "Maintainer" },
      { id: "rol_00000000000000000000000004", name: "Host" },
      { id: "rol_00000000000000000000000001", name: "Owner" },
    ];
    expect(inRoleOrder(roles).map((role) => role.name)).toEqual([
      "Owner",
      "Host",
      "Maintainer",
      "Operator",
      "Viewer",
      "Builder",
      "Moderator",
    ]);
  });
});

describe("node roles", () => {
  it("list the node's built-ins, its own, then the organisations' built-ins", () => {
    const roles = [
      { id: "rol_00000000000000000000000001", name: "Owner" },
      { id: "rol_custom_a", name: "Auditor" },
      { id: "rol_00000000000000000000000007", name: "Node Viewer" },
      { id: "rol_00000000000000000000000005", name: "Node Admin" },
      { id: "rol_00000000000000000000000003", name: "Viewer" },
    ];
    expect(roleGroupsOf(roles, "node")).toEqual([
      {
        group: "Node roles",
        roles: [
          { id: "rol_00000000000000000000000005", name: "Node Admin" },
          { id: "rol_00000000000000000000000007", name: "Node Viewer" },
          { id: "rol_custom_a", name: "Auditor" },
        ],
      },
      {
        group: "Organisation roles",
        roles: [
          { id: "rol_00000000000000000000000001", name: "Owner" },
          { id: "rol_00000000000000000000000003", name: "Viewer" },
        ],
      },
    ]);
  });

  it("makes a draft's adds and removes again on what someone else saved meanwhile", () => {
    expect(
      rebased(
        ["console.read", "files.read"],
        ["console.read", "console.send"],
        ["console.read", "files.read", "files.write", "settings.read"],
      ),
    ).toEqual(["console.read", "console.send", "settings.read"]);
    expect(rebased(["files.read"], [], ["files.read", "backups.manage"])).toEqual([]);
    expect(rebased([], ["console.send"], ["files.read"])).toEqual([
      "console.read",
      "console.send",
      "files.read",
    ]);
  });

  it("count who holds a role where its holders are counted, each person once", () => {
    const one = Ids.OrgId.make("org_01kbx6z1yq8wqz3y3m2v9n4t5a");
    const two = Ids.OrgId.make("org_01kbx6z1yq8wqz3y3m2v9n4t5b");
    const games = Ids.ProjectId.make("prj_01kbx6z1yq8wqz3y3m2v9n4t5f");
    const roleA = Ids.RoleId.make("rol_01kbx6z1yq8wqz3y3m2v9n4t5a");
    const roleB = Ids.RoleId.make("rol_01kbx6z1yq8wqz3y3m2v9n4t5b");
    const ada = Ids.PersonId.make("per_01kbx6z1yq8wqz3y3m2v9n4t5a");
    const bob = Ids.PersonId.make("per_01kbx6z1yq8wqz3y3m2v9n4t5b");
    const held = (person: Ids.PersonId, roleId: Ids.RoleId, scope: Access.Scope) => ({
      roleId,
      scope,
      person: { id: person, username: person, disabled: false },
    });
    const memberships = [
      held(ada, roleA, "node"),
      held(ada, roleB, Access.orgScope(one)),
      held(ada, roleB, Access.projectScope(games)),
      held(bob, roleB, Access.orgScope(two)),
    ];
    expect(holdingsOf(memberships, NODE_HOME)).toEqual(
      new Map([[roleA, { people: 1, memberships: 1 }]]),
    );
    expect(holdingsOf(memberships, one)).toEqual(new Map([[roleB, { people: 2, memberships: 3 }]]));
  });
});
