import { describe, expect, it } from "vitest";

import { holdingsOf, inRoleOrder, NODE_HOME, rebased, roleGroupsOf } from "./roles.ts";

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
    expect(roleGroupsOf(roles, NODE_HOME)).toEqual([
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
    // Mine: + console.send, - files.read. Theirs: + settings.read, + files.write.
    expect(
      rebased(
        ["console.read", "files.read"],
        ["console.read", "console.send"],
        ["console.read", "files.read", "files.write", "settings.read"],
      ),
    ).toEqual(["console.read", "console.send", "settings.read"]);
    // Taking one away takes what needs it, even what they added; adding one brings what it needs.
    expect(rebased(["files.read"], [], ["files.read", "backups.manage"])).toEqual([]);
    expect(rebased([], ["console.send"], ["files.read"])).toEqual([
      "console.read",
      "console.send",
      "files.read",
    ]);
  });

  it("count who holds a role where its holders are counted, each person once", () => {
    const held = (person: string, roleId: string, scope: string) => ({
      roleId,
      scope,
      person: { id: person, username: person, disabled: false },
    });
    const memberships = [
      held("ada", "rol_a", "node"),
      held("ada", "rol_b", "org:one"),
      held("ada", "rol_b", "project:games"),
      held("bob", "rol_b", "org:two"),
    ];
    expect(holdingsOf(memberships, NODE_HOME)).toEqual(
      new Map([["rol_a", { people: 1, memberships: 1 }]]),
    );
    expect(holdingsOf(memberships, "one")).toEqual(
      new Map([["rol_b", { people: 2, memberships: 3 }]]),
    );
  });
});
