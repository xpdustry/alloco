import { describe, expect, it } from "vitest";

import { inRoleOrder } from "./grid.ts";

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
