import { Access, Ids } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import {
  invitePayloadOf,
  MAX_INVITE_SCOPES,
  previewScopesOf,
  setInviteScope,
} from "./inviteDetails.ts";

const project = Access.projectScope(Ids.ProjectId.make("prj_3rjwbb"));
const unit = Access.unitScope(Ids.UnitId.make("unt_3rjwbb"));
const org = Access.orgScope(Ids.OrgId.make("org_3rjwbb"));
const roleId = Access.VIEWER_ROLE_ID;

describe("inviteDetails", () => {
  it("combines projects and servers, never a whole organisation", () => {
    assert.deepStrictEqual(setInviteScope([project], org, true), [project]);
    assert.deepStrictEqual(setInviteScope([project], unit, true), [project, unit]);
    assert.isNull(invitePayloadOf([project, org], roleId));
    assert.isNull(invitePayloadOf([], roleId));
  });

  it("stops at the most scopes one invite can carry", () => {
    const full = Array.from({ length: MAX_INVITE_SCOPES }, () => project);
    assert.strictEqual(setInviteScope(full, unit, true), full);
  });

  it("sends additional scopes only when there are some", () => {
    assert.deepStrictEqual(invitePayloadOf([project, project], roleId), { scope: project, roleId });
    assert.deepStrictEqual(invitePayloadOf([project, unit], roleId), {
      scope: project,
      additionalScopes: [unit],
      roleId,
    });
  });

  it("names each scope an invite gives once", () => {
    const shown = previewScopesOf({
      organisationName: "Xpdustry",
      roleName: "Viewer",
      scope: project,
      scopeName: "Xpdustry / games",
      additionalScopes: [unit, project],
      additionalScopeNames: [null, "again"],
      expiresAt: DateTime.makeUnsafe("2026-12-31T12:00:00Z"),
    });
    assert.deepStrictEqual(
      shown.map(({ label }) => label),
      ["Xpdustry / games", "a server"],
    );
  });
});
