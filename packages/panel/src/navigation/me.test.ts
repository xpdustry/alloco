import { describe, expect, it } from "vitest";

import { holdsOnNode, nodeTabFor, nodeTabsOf } from "./me.ts";

describe("holdsOnNode", () => {
  it("reads each permission the credential holds on the node", () => {
    const me = { node: ["power.read", "network.read", "node.read", "node.orgs"] } as const;
    expect(holdsOnNode(me, "node.read")).toBe(true);
    expect(holdsOnNode(me, "node.orgs")).toBe(true);
    expect(holdsOnNode(me, "node.settings")).toBe(false);
    expect(holdsOnNode(me, "people.read")).toBe(false);
    expect(holdsOnNode({ node: [] }, "node.read")).toBe(false);
  });
});

describe("nodeTabsOf", () => {
  it("opens each of the node's pages on what the node checks to answer it", () => {
    expect(nodeTabsOf({ node: [] })).toEqual([]);
    expect(nodeTabsOf({ node: ["node.read"] })).toEqual(["health", "system", "logs", "history"]);
    // Giving access to the node includes reading its members and roles, not its accounts.
    expect(nodeTabsOf({ node: ["node.access", "members.read"] })).toEqual(["roles"]);
    expect(nodeTabsOf({ node: ["people.read"] })).toEqual(["people"]);
  });
});

describe("nodeTabFor", () => {
  it("is the page asked for, or the first that may be opened", () => {
    const all = { node: ["node.read", "people.read", "members.read"] } as const;
    expect(nodeTabFor(all, "roles")).toBe("roles");
    expect(nodeTabFor({ node: ["people.read"] }, "health")).toBe("people");
    expect(nodeTabFor({ node: [] }, "health")).toBeUndefined();
  });
});
