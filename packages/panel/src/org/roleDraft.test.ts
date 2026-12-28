import { type Access, Ids, Permissions } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";

import { testRole } from "../account/shared/TestStage.ts";
import { roleEditOf } from "./roleDraft.ts";

const closed = (...ids: ReadonlyArray<Permissions.PermissionId>) => [...Permissions.closed(ids)];
const role = (permissions: Access.Role["permissions"], revision = 1) =>
  testRole({ id: Ids.RoleId.make("rol_3rjwbb"), builtIn: false, permissions, revision });

describe("roleEditOf", () => {
  const base = role(closed("files.read"));
  const edit = { base, permissions: closed("console.read"), merged: false };

  it("keeps what was added and taken away on top of someone else's change", () => {
    const live = role(closed("files.read", "members.read"), 2);
    const shown = roleEditOf(live, edit);
    assert.strictEqual(shown.base.revision, 2);
    assert.sameMembers([...shown.permissions], closed("members.read", "console.read"));
    assert.isTrue(shown.merged);
  });

  it("says nothing of a change that leaves the permissions alone", () => {
    const shown = roleEditOf(role(base.permissions, 2), edit);
    assert.strictEqual(shown.base.revision, 2);
    assert.isTrue(shown.dirty);
    assert.isFalse(shown.merged);
  });

  it("has nothing to save once someone else made the same change", () => {
    const shown = roleEditOf(role(edit.permissions, 2), edit);
    assert.isFalse(shown.dirty);
    assert.isFalse(shown.merged);
  });
});
