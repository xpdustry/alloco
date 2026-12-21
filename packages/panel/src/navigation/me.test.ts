import { describe, expect, it } from "vitest";

import { holdsOnNode, nodeTabFor, nodeTabsOf } from "./me.ts";

describe("holdsOnNode", () => {
  it("reads each permission the credential holds on the node", () => {
    const me = { node: ["status.read", "node.read", "node.orgs"] } as const;
    expect(holdsOnNode(me, "node.read")).toBe(true);
    expect(holdsOnNode(me, "node.orgs")).toBe(true);
    expect(holdsOnNode(me, "node.settings")).toBe(false);
    expect(holdsOnNode(me, "members.read")).toBe(false);
    expect(holdsOnNode({ node: [] }, "node.read")).toBe(false);
  });
});

describe("nodeTabsOf", () => {
  it("opens each of the node's pages on what the node checks to answer it", () => {
    expect(nodeTabsOf({ node: [] })).toEqual([]);
    expect(nodeTabsOf({ node: ["node.read"] })).toEqual(["health", "system", "logs", "history"]);
    // Whatever is given over people or access brings reading members: neither page is a dead end.
    expect(nodeTabsOf({ node: ["members.read"] })).toEqual(["people", "roles"]);
  });
});

describe("nodeTabFor", () => {
  it("is the page asked for, or the first that may be opened", () => {
    const all = { node: ["node.read", "members.read"] } as const;
    expect(nodeTabFor(all, "roles")).toBe("roles");
    expect(nodeTabFor({ node: ["members.read"] }, "health")).toBe("people");
    expect(nodeTabFor({ node: [] }, "health")).toBeUndefined();
  });
});
