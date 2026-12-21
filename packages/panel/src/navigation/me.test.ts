import { describe, expect, it } from "vitest";

import { holdsOnNode } from "./me.ts";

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
