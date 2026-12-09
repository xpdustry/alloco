import { describe, expect, it } from "vitest";

import { orgOr } from "./lastOrg.ts";

const orgs = [{ id: "org_a" }, { id: "org_b" }];

describe("the organisation a page without one in its path shows", () => {
  it("is the one last opened, while the person still sees it", () => {
    expect(orgOr(orgs, "org_b")).toBe("org_b");
  });

  it("falls back to the first one otherwise", () => {
    expect(orgOr(orgs, null)).toBe("org_a");
    expect(orgOr(orgs, "org_left")).toBe("org_a");
  });

  it("is none before the organisations load, or without any", () => {
    expect(orgOr(undefined, "org_b")).toBeNull();
    expect(orgOr([], "org_b")).toBeNull();
  });
});
