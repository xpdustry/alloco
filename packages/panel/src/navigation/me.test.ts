import { describe, expect, it } from "vitest";

import { atLeast, holdsOnNode } from "./me.ts";

const NONE = {
  console: "none",
  power: "none",
  data: "none",
  config: "none",
  network: "none",
  access: "none",
  node: "none",
} as const;

describe("levels", () => {
  it("include every level below them", () => {
    expect(atLeast("full", "read")).toBe(true);
    expect(atLeast("write", "write")).toBe(true);
    expect(atLeast("read", "write")).toBe(false);
    expect(atLeast("none", "read")).toBe(false);
    expect(atLeast("none", "none")).toBe(true);
  });

  it("are read per category on the node", () => {
    const me = { node: { ...NONE, node: "write", access: "read" } } as const;
    expect(holdsOnNode(me, "node", "read")).toBe(true);
    expect(holdsOnNode(me, "node", "write")).toBe(true);
    expect(holdsOnNode(me, "node", "full")).toBe(false);
    expect(holdsOnNode(me, "access", "write")).toBe(false);
    expect(holdsOnNode({ node: NONE }, "node", "read")).toBe(false);
  });
});
