import { TokenExtension } from "@alloco/contract/pure";
import { describe, expect, it } from "vitest";

import { byPlace, planExtension } from "./extension.ts";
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

const OPERATOR: TokenGrant = { scope: `org:${ORG}`, roleId: "rol_00000000000000000000000002" };

describe("planExtension", () => {
  it("adds a level the token lacks beside the grants it keeps", () => {
    const plan = planExtension([OPERATOR], additions(`data:write:${UNIT}`, "node:read"));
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
    const plan = planExtension([held, other], additions(`data:full:${UNIT}`));
    expect(plan.changes).toEqual([expect.objectContaining({ state: "raised", from: "read" })]);
    expect(plan.grants).toEqual([
      other,
      { scope: `unit:${UNIT}`, category: "data", level: "full" },
    ]);
  });

  it("changes nothing a token already holds as much of", () => {
    const held: TokenGrant = { scope: "node", category: "node", level: "full" };
    const plan = planExtension([held], additions("node:write"));
    expect(plan.changes).toEqual([expect.objectContaining({ state: "held", from: "full" })]);
    expect(plan.adds).toBe(false);
    expect(plan.grants).toEqual([held]);
  });

  it("groups what is asked by place", () => {
    const plan = planExtension(
      [],
      additions(`data:write:${UNIT}`, "node:read", `power:write:${UNIT}`),
    );
    expect(
      [...byPlace(plan.changes).entries()].map(([scope, changes]) => [scope, changes.length]),
    ).toEqual([
      [`unit:${UNIT}`, 2],
      ["node", 1],
    ]);
  });
});
