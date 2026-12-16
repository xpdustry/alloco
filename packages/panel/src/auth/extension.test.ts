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
