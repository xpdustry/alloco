import { BuiltInRoles } from "@alloco/contract/pure";
import { describe, expect, it } from "vitest";

import type { Schemas } from "../api/client.ts";
import { visibleInvites } from "./members.ts";
import { roleSummaryOf, viewerRoleOf } from "./roles.ts";

const local = { roleId: BuiltInRoles.HOST_ROLE_ID, createdAt: "2026-03-01T10:00:00Z" };

describe("access", () => {
  it("keeps invite history at the organisation and shows only pending links for the selected scope", () => {
    const now = Date.parse("2026-03-06T10:00:00Z");
    const link: Schemas["Invite"] = {
      id: "a",
      createdBy: "sam",
      organisationId: "o",
      scope: "unit:u",
      roleId: local.roleId,
      createdAt: local.createdAt,
      expiresAt: "2026-03-08T10:00:00Z",
      state: "pending",
    };
    const other = { ...link, id: "b", scope: "project:p" };
    const links: Schemas["Invite"][] = [
      other,
      link,
      { ...link, id: "c", state: "withdrawn" },
      { ...link, id: "d", state: "used" },
      { ...link, id: "e", expiresAt: new Date(now).toISOString() },
    ];
    expect(visibleInvites(links, "unit:u", now)).toEqual([link]);
    expect(visibleInvites(links, "project:p", now)).toEqual([other]);
    expect(visibleInvites(links, undefined, now).map(({ state }) => state)).toEqual([
      "pending",
      "pending",
      "withdrawn",
      "used",
      "expired",
    ]);
  });

  it("matches pending multi-scope invites on primary and additional scopes", () => {
    const now = Date.parse("2026-03-06T10:00:00Z");
    const multi: Schemas["Invite"] = {
      id: "inv_multi",
      createdBy: "sam",
      organisationId: "o",
      scope: "project:p1",
      additionalScopes: ["project:p2", "unit:u1"],
      roleId: local.roleId,
      createdAt: local.createdAt,
      expiresAt: "2026-03-08T10:00:00Z",
      state: "pending",
    };
    const used: Schemas["Invite"] = { ...multi, id: "inv_used", state: "used" };
    const listWithMulti: ReadonlyArray<Schemas["Invite"]> = [used, multi];
    expect(visibleInvites(listWithMulti, "project:p1", now)).toEqual([multi]);
    expect(visibleInvites(listWithMulti, "project:p2", now)).toEqual([multi]);
    expect(visibleInvites(listWithMulti, "unit:u1", now)).toEqual([multi]);
    expect(visibleInvites(listWithMulti, "unit:u2", now)).toEqual([]);
    expect(visibleInvites(listWithMulti, undefined, now)).toEqual([multi, used]);
  });

  it("defaults to each home's Viewer even when the first option is Owner", () => {
    expect(viewerRoleOf("o")).toBe(BuiltInRoles.VIEWER_ROLE_ID);
    expect(viewerRoleOf("node")).toBe(BuiltInRoles.NODE_VIEWER_ROLE_ID);
  });

  it("keeps project powers out of what a built-in role says it does on a server", () => {
    for (const role of BuiltInRoles.TENANT_ROLES) {
      expect(roleSummaryOf(role.id, "unit:u")).not.toMatch(/build|create servers/iu);
    }
  });
});
