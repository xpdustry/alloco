import { describe, expect, it, vi } from "vitest";

import { ALLOWED, CHECKING, deniedBecause, type Capability } from "../api/capabilities.ts";
import {
  buildInvitePayload,
  combineInviteGates,
  inviteCoversScope,
  inviteScopesOf,
  MAX_ADDITIONAL_SCOPES,
  MAX_INVITE_SCOPES,
  previewScopeKindOf,
  previewScopesOf,
  toggleInviteScope,
} from "./invites.ts";

describe("multi-scope invite helpers", () => {
  it("lists distinct scopes with the primary scope first and checks membership", () => {
    const single = { scope: "org:o" };
    expect(inviteScopesOf(single)).toEqual(["org:o"]);
    expect(inviteCoversScope(single, "org:o")).toBe(true);
    expect(inviteCoversScope(single, "project:p1")).toBe(false);

    const multi = {
      scope: "project:p1",
      additionalScopes: ["unit:u1", "project:p1", "project:p2", "unit:u1"],
    };
    expect(inviteScopesOf(multi)).toEqual(["project:p1", "unit:u1", "project:p2"]);
    expect(inviteCoversScope(multi, "project:p2")).toBe(true);
    expect(inviteCoversScope(multi, "unit:u1")).toBe(true);
    expect(inviteCoversScope(multi, "unit:u2")).toBe(false);
  });

  it("toggles project and server scopes up to the 20-scope cap without allowing standalone scopes", () => {
    let selected: ReadonlyArray<string> = [];
    selected = toggleInviteScope(selected, "org:o");
    selected = toggleInviteScope(selected, "node");
    expect(selected).toEqual([]);

    for (let index = 0; index < MAX_INVITE_SCOPES + 3; index += 1) {
      selected = toggleInviteScope(selected, `project:p${index}`);
    }
    expect(selected).toHaveLength(MAX_INVITE_SCOPES);
    expect(selected).not.toContain(`project:p${MAX_INVITE_SCOPES}`);

    // Removing frees a slot, and removing the last item leaves an empty list (no escalation).
    selected = toggleInviteScope(selected, "project:p0");
    expect(selected).toHaveLength(MAX_ADDITIONAL_SCOPES);
    selected = toggleInviteScope(selected, "unit:u1");
    expect(selected).toHaveLength(MAX_INVITE_SCOPES);
    expect(selected.at(-1)).toBe("unit:u1");

    expect(toggleInviteScope(["project:p1"], "project:p1")).toEqual([]);
  });

  it("builds single-scope payloads without additionalScopes and enforces multi-scope rules", () => {
    expect(buildInvitePayload([], "viewer")).toBeNull();
    expect(buildInvitePayload(["org:o"], "viewer")).toEqual({ scope: "org:o", roleId: "viewer" });
    expect("additionalScopes" in (buildInvitePayload(["org:o"], "viewer") ?? {})).toBe(false);
    expect(buildInvitePayload(["node"], "node_viewer")).toEqual({
      scope: "node",
      roleId: "node_viewer",
    });
    expect(buildInvitePayload(["project:p1"], "viewer")).toEqual({
      scope: "project:p1",
      roleId: "viewer",
    });

    expect(buildInvitePayload(["project:p1", "unit:u1", "project:p2"], "host")).toEqual({
      scope: "project:p1",
      additionalScopes: ["unit:u1", "project:p2"],
      roleId: "host",
    });

    // Org and node scopes must stand alone.
    expect(buildInvitePayload(["org:o", "project:p1"], "viewer")).toBeNull();
    expect(buildInvitePayload(["project:p1", "org:o"], "viewer")).toBeNull();
    expect(buildInvitePayload(["node", "project:p1"], "viewer")).toBeNull();

    // At most 19 additional scopes (20 total).
    const twenty = Array.from({ length: MAX_INVITE_SCOPES }, (_, index) => `unit:u${index}`);
    const payload = buildInvitePayload(twenty, "viewer");
    expect(payload?.scope).toBe("unit:u0");
    expect(payload?.additionalScopes).toHaveLength(MAX_ADDITIONAL_SCOPES);
    expect(buildInvitePayload([...twenty, "unit:u20"], "viewer")).toBeNull();
  });

  it("picks the broadest scope kind for role details and summaries", () => {
    expect(previewScopeKindOf(["unit:u1", "unit:u2"], "org:o")).toBe("unit:u1");
    expect(previewScopeKindOf(["unit:u1", "project:p1"], "org:o")).toBe("project:p1");
    expect(previewScopeKindOf(["project:p1", "org:o"], "org:o")).toBe("org:o");
    expect(previewScopeKindOf(["node"], "org:o")).toBe("node");
    expect(previewScopeKindOf([], "org:o")).toBe("org:o");
  });

  it("combines per-scope capability checks cleanly", () => {
    expect(combineInviteGates([])).toEqual(ALLOWED);
    expect(combineInviteGates([ALLOWED, ALLOWED])).toEqual(ALLOWED);
    expect(combineInviteGates([ALLOWED, CHECKING])).toEqual(CHECKING);

    const denied = deniedBecause("Requires Owner");
    expect(combineInviteGates([denied], ["Alpha"])).toEqual(denied);
    expect(combineInviteGates([ALLOWED, denied], ["Alpha", "Beta"])).toEqual(
      deniedBecause("Beta: Requires Owner"),
    );
    expect(combineInviteGates([denied, denied, denied], ["Alpha", "Beta", "Gamma"])).toEqual(
      deniedBecause("Alpha, Beta and 1 more: Requires Owner"),
    );

    const retryA = vi.fn();
    const retryB = vi.fn();
    const failedA: Capability = {
      state: "failed",
      allowed: false,
      reason: "Could not verify permissions.",
      error: new Error("offline"),
      retry: retryA,
    };
    const failedB: Capability = {
      state: "failed",
      allowed: false,
      reason: "Could not verify permissions.",
      error: new Error("timeout"),
      retry: retryB,
    };
    const combined = combineInviteGates([denied, failedA, failedB]);
    expect(combined.state).toBe("failed");
    if (combined.state === "failed") {
      combined.retry();
      expect(retryA).toHaveBeenCalledOnce();
      expect(retryB).toHaveBeenCalledOnce();
    }
  });

  it("aligns preview scope names with additionalScopes and falls back when a name is null", () => {
    expect(
      previewScopesOf({
        scope: "org:o",
        scopeName: "xpdustry",
      }),
    ).toEqual([{ scope: "org:o", kind: "org", label: "the entire organisation" }]);

    expect(
      previewScopesOf({
        scope: "node",
        scopeName: null,
      }),
    ).toEqual([{ scope: "node", kind: "node", label: "every organisation and the node itself" }]);

    expect(
      previewScopesOf({
        scope: "project:p1",
        scopeName: "xpdustry / alpha",
        additionalScopes: ["unit:u1", "project:p2", "unit:u2"],
        additionalScopeNames: ["xpdustry / beta / lobby", null, null],
      }),
    ).toEqual([
      { scope: "project:p1", kind: "project", label: "xpdustry / alpha" },
      { scope: "unit:u1", kind: "unit", label: "xpdustry / beta / lobby" },
      { scope: "project:p2", kind: "project", label: "a project" },
      { scope: "unit:u2", kind: "unit", label: "a server" },
    ]);
  });
});
