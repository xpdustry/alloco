import { BuiltInRoles, TokenExtension } from "@alloco/contract/pure";
import { describe, expect, it } from "vitest";

import { planExtension } from "./extension.ts";
import type { TokenGrant } from "./grants.ts";

const ORG = "org_01kbx6z1yq8wqz3y3m2v9n4t5c";
const UNIT = "unt_01kbx6z1yq8wqz3y3m2v9n4t5d";
const TOKEN = "tok_01kbx6z1yq8wqz3y3m2v9n4t5e";

const additions = (...add: ReadonlyArray<string>) => {
  const query = new URLSearchParams(add.map((each) => ["add", each]));
  const extension = TokenExtension.parse(`/account/tokens/${TOKEN}`, `?${query.toString()}`);
  if (extension === undefined) throw new Error("The link does not parse.");
  return extension.add;
};

/** The built-in roles, as anyone reads them; every other role cannot be read. */
const levelsOfRole = (_scope: string, role: string) =>
  BuiltInRoles.ALL_ROLES.find((each) => each.id === role)?.levels;

const OPERATOR: TokenGrant = { scope: `org:${ORG}`, roleId: "rol_00000000000000000000000002" };

describe("planExtension", () => {
  it("adds a level the token lacks beside the grants it keeps", () => {
    const plan = planExtension(
      [OPERATOR],
      additions(`data:write:${UNIT}`, "node:read"),
      levelsOfRole,
    );
    expect(plan.changes.map((change) => change.state)).toEqual(["new", "new"]);
    expect(plan.adds).toBe(true);
    expect(plan.grants).toEqual([
      OPERATOR,
      { scope: `unit:${UNIT}`, category: "data", level: "write" },
      { scope: "node", category: "node", level: "read" },
    ]);
  });

  it("replaces a lower level of the same category and place", () => {
    const held: TokenGrant = { scope: `unit:${UNIT}`, category: "data", level: "read" };
    const other: TokenGrant = { scope: `unit:${UNIT}`, category: "console", level: "read" };
    const plan = planExtension([held, other], additions(`data:full:${UNIT}`), levelsOfRole);
    expect(plan.changes).toEqual([expect.objectContaining({ state: "raised", from: "read" })]);
    expect(plan.grants).toEqual([
      other,
      { scope: `unit:${UNIT}`, category: "data", level: "full" },
    ]);
  });

  it("changes nothing a token already holds as much of", () => {
    const held: TokenGrant = { scope: "node", category: "node", level: "full" };
    const plan = planExtension([held], additions("node:write"), levelsOfRole);
    expect(plan.changes).toEqual([expect.objectContaining({ state: "held", from: "full" })]);
    expect(plan.adds).toBe(false);
    expect(plan.grants).toEqual([held]);
  });

  it("counts what the token holds through its role on that scope", () => {
    const viewer: TokenGrant = { scope: `org:${ORG}`, roleId: BuiltInRoles.VIEWER_ROLE_ID };
    const plan = planExtension(
      [viewer],
      additions(`data:read:${ORG}`, `config:write:${ORG}`),
      levelsOfRole,
    );
    expect(plan.changes).toEqual([
      expect.objectContaining({ state: "held", from: "read" }),
      expect.objectContaining({ state: "raised", from: "read" }),
    ]);
    expect(plan.grants).toEqual([
      viewer,
      { scope: `org:${ORG}`, category: "config", level: "write" },
    ]);
  });

  it("does not claim a token holds nothing under a role it cannot read", () => {
    const custom: TokenGrant = { scope: `org:${ORG}`, roleId: "rol_01kbx6z1yq8wqz3y3m2v9n4t5r" };
    const plan = planExtension([custom], additions(`config:read:${ORG}`), levelsOfRole);
    expect(plan.changes).toEqual([expect.objectContaining({ state: "raised", from: "unknown" })]);
    expect(plan.grants).toEqual([
      custom,
      { scope: `org:${ORG}`, category: "config", level: "read" },
    ]);
  });

  it("still counts a level held beside a role it cannot read", () => {
    const custom: TokenGrant = { scope: `org:${ORG}`, roleId: "rol_01kbx6z1yq8wqz3y3m2v9n4t5r" };
    const data: TokenGrant = { scope: `org:${ORG}`, category: "data", level: "write" };
    const plan = planExtension([custom, data], additions(`data:read:${ORG}`), levelsOfRole);
    expect(plan.changes).toEqual([expect.objectContaining({ state: "held", from: "write" })]);
    expect(plan.adds).toBe(false);
  });
});

describe("planExtension over the places that hold the one asked", () => {
  const PROJECT = "prj_01kbx6z1yq8wqz3y3m2v9n4t5f";
  const covering = (scope: string) =>
    scope === `unit:${UNIT}` ? ["node", `org:${ORG}`, `project:${PROJECT}`, scope] : [scope];

  it("counts a role or a level on the organisation or the node as held on a server in it", () => {
    const onServer = additions(`data:write:${UNIT}`, `config:full:${UNIT}`);
    const plan = planExtension([OPERATOR], onServer, levelsOfRole, covering);
    // Operator on the organisation gives Data write there, so on every server in it.
    expect(plan.changes.map((change) => [change.state, change.from])).toEqual([
      ["held", "write"],
      ["raised", "read"],
    ]);
    const nodeWide: TokenGrant = { scope: "node", category: "config", level: "full" };
    expect(
      planExtension([nodeWide], onServer, levelsOfRole, covering).changes.map((c) => c.state),
    ).toEqual(["new", "held"]);
    // A level on a server says nothing of its project.
    const below: TokenGrant = { scope: `unit:${UNIT}`, category: "data", level: "full" };
    expect(
      planExtension([below], additions(`data:read:${PROJECT}`), levelsOfRole, covering).changes,
    ).toEqual([
      {
        addition: { category: "data", level: "read", scope: `project:${PROJECT}` },
        state: "new",
        from: null,
      },
    ]);
  });

  it("says unknown under a role on a holding place it cannot read", () => {
    const custom: TokenGrant = { scope: `org:${ORG}`, roleId: "rol_custom" };
    const plan = planExtension([custom], additions(`power:write:${UNIT}`), levelsOfRole, covering);
    expect(plan.changes[0]?.from).toBe("unknown");
  });
});
