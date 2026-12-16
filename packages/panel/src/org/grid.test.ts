import { describe, expect, it } from "vitest";

import { inRoleOrder, matrixRows, NODE_HOME, permissionDetail, roleGroupsOf } from "./grid.ts";

describe("roles", () => {
  it("list Owner, Host, Operator, Viewer, then custom roles by name", () => {
    const roles = [
      { id: "rol_custom_b", name: "Moderator" },
      { id: "rol_00000000000000000000000003", name: "Viewer" },
      { id: "rol_00000000000000000000000002", name: "Operator" },
      { id: "rol_custom_a", name: "Builder" },
      { id: "rol_00000000000000000000000004", name: "Host" },
      { id: "rol_00000000000000000000000001", name: "Owner" },
    ];
    expect(inRoleOrder(roles).map((role) => role.name)).toEqual([
      "Owner",
      "Host",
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
        group: "In every organisation",
        roles: [
          { id: "rol_00000000000000000000000001", name: "Owner" },
          { id: "rol_00000000000000000000000003", name: "Viewer" },
        ],
      },
    ]);
  });
});

describe("matrix", () => {
  it("shows the Node row on the node, locks it elsewhere, and leaves it off organisation roles", () => {
    const ids = (rows: ReturnType<typeof matrixRows>) => rows.map((row) => row.id);
    expect(ids(matrixRows({ atNode: true, nodeRow: true }))).toEqual([
      "node",
      "access",
      "config",
      "power",
      "data",
      "console",
      "network",
    ]);
    expect(matrixRows({ atNode: false, nodeRow: true })[0]).toMatchObject({
      id: "node",
      locked: true,
    });
    expect(ids(matrixRows({ atNode: false, nodeRow: false }))).not.toContain("node");
  });

  it("offers None on every row of a token, and only where a role can hold it otherwise", () => {
    const power = (noneAlways: boolean) =>
      matrixRows({ atNode: false, nodeRow: false, noneAlways }).find((row) => row.id === "power");
    expect(power(false)?.means.none).toBeUndefined();
    expect(power(true)?.means.none).toBeDefined();
    expect(power(true)?.means.full).toBeUndefined();
  });
});

describe("network", () => {
  it("says that write reaches private ports, on a server as on an organisation", () => {
    for (const scope of ["unit:unt_x", "project:prj_x", "org:org_x"]) {
      expect(permissionDetail(scope, "network", "write")).toBe(
        "Manage ports and domains, and connect to private ports",
      );
    }
  });

  it("warns that a private port reaches databases too", () => {
    const network = matrixRows({ atNode: false, nodeRow: false }).find(
      (row) => row.id === "network",
    );
    expect(network?.warns?.write).toContain("databases included");
  });
});
